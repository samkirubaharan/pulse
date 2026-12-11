// Hosted-mode tests: config, keys, signed OAuth state, PKCE, Google ID token
// checks, origin checks and per-site access. Same setup as the other suites:
// Node's built-in test runner with type stripping, no dependencies.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseMode,
  readHostedConfig,
  generateIngestKey,
  looksLikeIngestKey,
  sha256Hex,
  parseBearer,
  signPayload,
  verifyPayload,
  newOAuthState,
  pkceChallenge,
  safeNextPath,
  buildGoogleAuthUrl,
  callbackUrl,
  decodeJwtClaims,
  validateIdTokenClaims,
  isSameOrigin,
  decideSite,
  cleanSiteName,
  DEFAULT_SITE_ID,
  OAUTH_TTL_MS,
  type OAuthState,
} from '../apps/dashboard/lib/hosted/core.ts';

const SECRET = 'x'.repeat(40);
const GOOD_ENV = {
  GOOGLE_CLIENT_ID: 'cid.apps.googleusercontent.com',
  GOOGLE_CLIENT_SECRET: 'csecret',
  PULSE_PUBLIC_URL: 'https://pulse.example.com/',
  PULSE_SESSION_SECRET: SECRET,
};

// ---- mode + config ------------------------------------------------------------

test('mode defaults to self-hosted; only "hosted" switches it', () => {
  assert.equal(parseMode(undefined), 'self-hosted');
  assert.equal(parseMode(''), 'self-hosted');
  assert.equal(parseMode('selfhosted'), 'self-hosted');
  assert.equal(parseMode(' Hosted '), 'hosted');
});

test('hosted config: complete env is accepted and the URL is normalised', () => {
  const r = readHostedConfig(GOOD_ENV);
  assert.equal(r.ok, true);
  if (r.ok) {
    assert.equal(r.config.publicUrl, 'https://pulse.example.com');
    assert.deepEqual(r.config.allowedEmailDomains, []);
  }
});

test('hosted config: names every missing setting', () => {
  const r = readHostedConfig({});
  assert.equal(r.ok, false);
  if (!r.ok) {
    assert.deepEqual(r.missing.sort(), [
      'GOOGLE_CLIENT_ID',
      'GOOGLE_CLIENT_SECRET',
      'PULSE_PUBLIC_URL',
      'PULSE_SESSION_SECRET',
    ]);
  }
});

test('hosted config: rejects plain http off localhost and a short secret', () => {
  const r = readHostedConfig({ ...GOOD_ENV, PULSE_PUBLIC_URL: 'http://pulse.example.com', PULSE_SESSION_SECRET: 'short' });
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.problems.length, 2);
  const local = readHostedConfig({ ...GOOD_ENV, PULSE_PUBLIC_URL: 'http://localhost:3000' });
  assert.equal(local.ok, true);
});

test('hosted config: email domain allow-list is parsed', () => {
  const r = readHostedConfig({ ...GOOD_ENV, PULSE_ALLOWED_EMAIL_DOMAINS: ' Acme.com, @example.org ,' });
  assert.equal(r.ok, true);
  if (r.ok) assert.deepEqual(r.config.allowedEmailDomains, ['acme.com', 'example.org']);
});

// ---- ingest keys --------------------------------------------------------------

test('ingest keys: well-formed, unique, stored only as a hash', () => {
  const a = generateIngestKey();
  const b = generateIngestKey();
  assert.ok(looksLikeIngestKey(a.key), a.key);
  assert.notEqual(a.key, b.key);
  assert.equal(a.hash, sha256Hex(a.key));
  assert.ok(a.key.startsWith(a.displayPrefix));
  assert.equal(a.displayPrefix.length, 12);
  assert.ok(!looksLikeIngestKey('pulse_short'));
});

test('bearer header parsing', () => {
  assert.equal(parseBearer('Bearer abc'), 'abc');
  assert.equal(parseBearer('bearer   abc  '), 'abc');
  assert.equal(parseBearer('Basic abc'), null);
  assert.equal(parseBearer('Bearer a b'), null);
  assert.equal(parseBearer(null), null);
});

// ---- signed state + PKCE ------------------------------------------------------

test('signed payload round-trips and rejects tampering or the wrong secret', () => {
  const st = newOAuthState('/alerts');
  const tok = signPayload(st, SECRET);
  assert.deepEqual(verifyPayload<OAuthState>(tok, SECRET), st);
  assert.equal(verifyPayload(tok, 'y'.repeat(40)), null);
  const [body, sig] = tok.split('.');
  const forged = Buffer.from(JSON.stringify({ ...st, next: '/evil' })).toString('base64url');
  assert.equal(verifyPayload(`${forged}.${sig}`, SECRET), null);
  assert.equal(verifyPayload(`${body}.`, SECRET), null);
  assert.equal(verifyPayload('garbage', SECRET), null);
  assert.equal(verifyPayload(null, SECRET), null);
});

test('OAuth state expires after the window and cleans its next path', () => {
  const now = 1_000_000;
  const st = newOAuthState('https://evil.example', now);
  assert.equal(st.exp, now + OAUTH_TTL_MS);
  assert.equal(st.next, '/');
  assert.notEqual(st.state, newOAuthState('/', now).state);
});

test('PKCE S256 matches the RFC 7636 test vector', () => {
  assert.equal(
    pkceChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'),
    'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
  );
});

test('post-sign-in destination stays on this site', () => {
  assert.equal(safeNextPath('/alerts?flow=drift'), '/alerts?flow=drift');
  assert.equal(safeNextPath('//evil.example/x'), '/');
  assert.equal(safeNextPath('/\\evil.example'), '/');
  assert.equal(safeNextPath('https://evil.example'), '/');
  assert.equal(safeNextPath('/login'), '/');
  assert.equal(safeNextPath('/api/auth/logout'), '/');
  assert.equal(safeNextPath('/x\r\nSet-Cookie: a=b'), '/');
  assert.equal(safeNextPath(undefined), '/');
});

// ---- Google ------------------------------------------------------------------

test('Google auth URL carries PKCE, nonce, state and the callback', () => {
  const u = new URL(
    buildGoogleAuthUrl({
      clientId: 'cid',
      redirectUri: callbackUrl('https://pulse.example.com'),
      state: 'st',
      nonce: 'nn',
      codeChallenge: 'cc',
    }),
  );
  assert.equal(u.origin + u.pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
  const p = u.searchParams;
  assert.equal(p.get('client_id'), 'cid');
  assert.equal(p.get('redirect_uri'), 'https://pulse.example.com/api/auth/google/callback');
  assert.equal(p.get('response_type'), 'code');
  assert.equal(p.get('scope'), 'openid email profile');
  assert.equal(p.get('state'), 'st');
  assert.equal(p.get('nonce'), 'nn');
  assert.equal(p.get('code_challenge'), 'cc');
  assert.equal(p.get('code_challenge_method'), 'S256');
});

const NOW = Date.UTC(2026, 11, 11, 12, 0, 0);
const goodClaims = (over: Record<string, unknown> = {}) => ({
  iss: 'https://accounts.google.com',
  aud: 'cid',
  sub: '1234567890',
  email: 'Sam@Example.com',
  email_verified: true,
  name: 'Sam',
  picture: 'https://lh3.googleusercontent.com/a/x',
  nonce: 'nn',
  exp: Math.floor(NOW / 1000) + 3600,
  ...over,
});
const check = (claims: Record<string, unknown> | null, extra: object = {}) =>
  validateIdTokenClaims(claims, { clientId: 'cid', nonce: 'nn', now: NOW, ...extra });

test('ID token: good claims give the identity, email lower-cased', () => {
  const r = check(goodClaims());
  assert.equal(r.ok, true);
  if (r.ok) assert.deepEqual(r.identity, {
    sub: '1234567890',
    email: 'sam@example.com',
    name: 'Sam',
    picture: 'https://lh3.googleusercontent.com/a/x',
  });
});

test('ID token: each bad claim is refused with its reason', () => {
  const cases: Array<[Record<string, unknown> | null, string, object?]> = [
    [null, 'unreadable-token'],
    [goodClaims({ iss: 'https://evil.example' }), 'wrong-issuer'],
    [goodClaims({ aud: 'someone-else' }), 'wrong-audience'],
    [goodClaims({ exp: Math.floor(NOW / 1000) - 3600 }), 'expired'],
    [goodClaims({ nonce: 'replayed' }), 'wrong-nonce'],
    [goodClaims({ sub: '' }), 'no-subject'],
    [goodClaims({ email: undefined }), 'no-email'],
    [goodClaims({ email_verified: false }), 'email-not-verified'],
    [goodClaims(), 'domain-not-allowed', { allowedEmailDomains: ['acme.com'] }],
  ];
  for (const [claims, reason, extra] of cases) {
    const r = check(claims, extra ?? {});
    assert.equal(r.ok, false, reason);
    if (!r.ok) assert.equal(r.reason, reason);
  }
  assert.equal(check(goodClaims(), { allowedEmailDomains: ['example.com'] }).ok, true);
  assert.equal(check(goodClaims({ iss: 'accounts.google.com', aud: ['cid', 'x'] })).ok, true);
});

test('JWT claims decode, and junk decodes to null', () => {
  const b = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
  assert.deepEqual(decodeJwtClaims(`${b({ alg: 'RS256' })}.${b({ sub: 'x' })}.sig`), { sub: 'x' });
  assert.equal(decodeJwtClaims('a.b'), null);
  assert.equal(decodeJwtClaims('a.!!!.c'), null);
});

// ---- origin + site access -----------------------------------------------------

test('same-origin check for cookie-authenticated writes', () => {
  assert.equal(isSameOrigin('https://pulse.example.com', 'https://pulse.example.com'), true);
  assert.equal(isSameOrigin('https://evil.example', 'https://pulse.example.com'), false);
  assert.equal(isSameOrigin('https://pulse.example.com.evil.example', 'https://pulse.example.com'), false);
  assert.equal(isSameOrigin(null, 'https://pulse.example.com'), false);
  assert.equal(isSameOrigin('null', 'https://pulse.example.com'), false);
});

const mine = [
  { site_id: 'site_a', role: 'owner' as const },
  { site_id: 'site_b', role: 'member' as const },
];

test('self-hosted mode always reads the default site, signed in or not', () => {
  const r = decideSite({ mode: 'self-hosted', userId: null, requestedSiteId: 'site_x', memberships: [] });
  assert.deepEqual(r, { ok: true, siteId: DEFAULT_SITE_ID, role: 'owner' });
});

test('hosted mode: sign-in, membership and owner rules', () => {
  assert.deepEqual(
    decideSite({ mode: 'hosted', userId: null, requestedSiteId: null, memberships: mine }),
    { ok: false, status: 401, error: 'sign-in-required' },
  );
  assert.deepEqual(
    decideSite({ mode: 'hosted', userId: 'u', requestedSiteId: null, memberships: [] }),
    { ok: false, status: 409, error: 'no-site' },
  );
  assert.deepEqual(
    decideSite({ mode: 'hosted', userId: 'u', requestedSiteId: null, memberships: mine }),
    { ok: true, siteId: 'site_a', role: 'owner' },
  );
  assert.deepEqual(
    decideSite({ mode: 'hosted', userId: 'u', requestedSiteId: 'site_b', memberships: mine }),
    { ok: true, siteId: 'site_b', role: 'member' },
  );
  // Someone else's site is refused even if its id is guessed.
  assert.deepEqual(
    decideSite({ mode: 'hosted', userId: 'u', requestedSiteId: 'site_other', memberships: mine }),
    { ok: false, status: 403, error: 'not-a-member' },
  );
  // The default site has no members in hosted mode, so it can't be reached.
  assert.equal(
    decideSite({ mode: 'hosted', userId: 'u', requestedSiteId: DEFAULT_SITE_ID, memberships: mine }).ok,
    false,
  );
  assert.deepEqual(
    decideSite({ mode: 'hosted', userId: 'u', requestedSiteId: 'site_b', memberships: mine, needOwner: true }),
    { ok: false, status: 403, error: 'owner-only' },
  );
});

test('site names are trimmed and bounded', () => {
  assert.equal(cleanSiteName('  My   shop  '), 'My shop');
  assert.equal(cleanSiteName(''), null);
  assert.equal(cleanSiteName('x'.repeat(81)), null);
  assert.equal(cleanSiteName(42), null);
});

// ---- tenancy guard -------------------------------------------------------------

// Every query against a per-site table must name site_id, so no read or write
// can cross from one site to another. This reads the SQL in the data layer and
// fails if a statement leaves it out.
test('every SQL statement on per-site tables filters or sets site_id', async () => {
  const { readFileSync } = await import('node:fs');
  const PER_SITE = ['spans', 'alerts', 'evals', 'advisor_notes', 'ingest_keys', 'site_baselines'];
  const files = ['../apps/dashboard/lib/db.ts', '../apps/dashboard/lib/hosted/store.ts', '../apps/dashboard/lib/baselines.ts'];
  // Statements that are allowed to span sites, with the reason.
  const ALLOWED = [
    /SELECT COUNT\(\*\) AS c FROM information_schema/, // schema migration check
    /INSERT INTO spans_by_site/, // one-off migration copies every row into 'default'
    /SELECT DISTINCT site_id FROM spans/, // cron lists sites, then works per site
    /FROM ingest_keys WHERE key_hash = \?/, // the key itself picks the site
    /UPDATE ingest_keys SET last_used_at = CURRENT_TIMESTAMP WHERE id = \?/, // id came from that lookup
    /DELETE FROM \$\{table\} WHERE site_id/, // deleteSite loop
  ];
  let checked = 0;
  for (const f of files) {
    const src = readFileSync(new URL(f, import.meta.url), 'utf8');
    for (const m of src.matchAll(/`([^`]*)`/g)) {
      const sql = m[1];
      if (!/\b(SELECT|INSERT|UPDATE|DELETE)\b/.test(sql)) continue;
      const tables = PER_SITE.filter((t) =>
        new RegExp(`\\b(FROM|INTO|UPDATE|JOIN)\\s+${t}\\b`).test(sql),
      );
      if (tables.length === 0) continue;
      if (ALLOWED.some((re) => re.test(sql))) continue;
      checked++;
      assert.ok(/site_id/.test(sql), `${f}: statement on ${tables.join(', ')} without site_id:\n${sql.trim()}`);
    }
  }
  assert.ok(checked >= 20, `expected to check the data layer's statements, checked ${checked}`);
});

// Every API route works out its site (or its user, or its ingest key) before
// touching data, so nothing in the dashboard is reachable without it.
test('every API route resolves its site, user or ingest key', async () => {
  const { readdirSync, readFileSync, statSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const root = fileURLToPath(new URL('../apps/dashboard/app/api/', import.meta.url));
  const routes: string[] = [];
  const walk = (d: string) => {
    for (const n of readdirSync(d)) {
      const p = join(d, n);
      if (statSync(p).isDirectory()) walk(p);
      else if (n === 'route.ts') routes.push(p);
    }
  };
  walk(root);
  const GUARDS = /siteContext\(|accountUser\(|ingestSite\(|isHosted\(\)|pulseMode\(\)/;
  assert.ok(routes.length >= 25, `found ${routes.length} routes`);
  for (const r of routes) {
    assert.ok(GUARDS.test(readFileSync(r, 'utf8')), `${r.slice(root.length)} has no site/user check`);
  }
});
