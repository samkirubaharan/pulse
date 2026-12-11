// Hosted-mode core: the pure pieces of sign-in, sessions, ingest keys and
// per-site access. Everything here depends only on node:crypto so the test
// suite can import it directly with Node's type stripping (no install).
//
// Pulse runs in one of two modes, chosen by PULSE_MODE:
//
//   self-hosted (default)  One team, one site. No sign-in. Every row lives in
//                          the built-in site "default". This is how Pulse has
//                          always worked, and it keeps working unchanged.
//   hosted                 Many users sign in with Google. Each user owns one
//                          or more sites; each site has its own ingest keys and
//                          its own spans, alerts, evals and advisor notes.
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export type PulseMode = 'self-hosted' | 'hosted';

/** The single site every row belongs to in self-hosted mode. */
export const DEFAULT_SITE_ID = 'default';

export const SESSION_COOKIE = 'pulse_session';
export const SITE_COOKIE = 'pulse_site';
export const OAUTH_COOKIE = 'pulse_oauth';

/** Sessions last 30 days. */
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** The Google round trip has 10 minutes to come back. */
export const OAUTH_TTL_MS = 10 * 60 * 1000;

/** Largest span batch POST /api/spans accepts. */
export const MAX_SPANS_PER_BATCH = 1000;

const INGEST_KEY_PREFIX = 'pulse_';

type Env = Record<string, string | undefined>;

// ---- Mode + config ----------------------------------------------------------

export function parseMode(raw: string | undefined | null): PulseMode {
  const v = (raw ?? '').trim().toLowerCase();
  return v === 'hosted' ? 'hosted' : 'self-hosted';
}

export interface HostedConfig {
  googleClientId: string;
  googleClientSecret: string;
  /** Public base URL of the hosted app, no trailing slash. */
  publicUrl: string;
  /** Secret used to sign the short-lived OAuth state cookie. */
  sessionSecret: string;
  /** Optional: only these email domains may sign in (empty = anyone). */
  allowedEmailDomains: string[];
}

export type ConfigResult =
  | { ok: true; config: HostedConfig }
  | { ok: false; missing: string[]; problems: string[] };

/**
 * Reads and checks the settings hosted mode needs. Self-hosted mode needs
 * none of them.
 */
export function readHostedConfig(env: Env): ConfigResult {
  const missing: string[] = [];
  const problems: string[] = [];
  const need = (k: string) => {
    const v = (env[k] ?? '').trim();
    if (!v) missing.push(k);
    return v;
  };
  const googleClientId = need('GOOGLE_CLIENT_ID');
  const googleClientSecret = need('GOOGLE_CLIENT_SECRET');
  const publicUrlRaw = need('PULSE_PUBLIC_URL');
  const sessionSecret = need('PULSE_SESSION_SECRET');

  let publicUrl = publicUrlRaw.replace(/\/+$/, '');
  if (publicUrl) {
    try {
      const u = new URL(publicUrl);
      const local = u.hostname === 'localhost' || u.hostname === '127.0.0.1';
      if (u.protocol !== 'https:' && !(local && u.protocol === 'http:')) {
        problems.push('PULSE_PUBLIC_URL must use https (http is allowed only for localhost)');
      }
      publicUrl = u.origin;
    } catch {
      problems.push('PULSE_PUBLIC_URL is not a valid URL');
    }
  }
  if (sessionSecret && sessionSecret.length < 32) {
    problems.push('PULSE_SESSION_SECRET must be at least 32 characters');
  }
  const allowedEmailDomains = (env.PULSE_ALLOWED_EMAIL_DOMAINS ?? '')
    .split(',')
    .map((d) => d.trim().toLowerCase().replace(/^@/, ''))
    .filter(Boolean);

  if (missing.length || problems.length) return { ok: false, missing, problems };
  return {
    ok: true,
    config: { googleClientId, googleClientSecret, publicUrl, sessionSecret, allowedEmailDomains },
  };
}

// ---- Tokens, hashes, keys ---------------------------------------------------

export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}

export function sha256Hex(s: string): string {
  return createHash('sha256').update(s).digest('hex');
}

export function newId(prefix: string): string {
  return `${prefix}_${randomBytes(12).toString('base64url')}`;
}

/**
 * A new ingest key. The full key is shown to the user once; only its hash and
 * a short display prefix are stored.
 */
export function generateIngestKey(): { key: string; hash: string; displayPrefix: string } {
  const key = INGEST_KEY_PREFIX + randomBytes(24).toString('base64url');
  return { key, hash: sha256Hex(key), displayPrefix: key.slice(0, INGEST_KEY_PREFIX.length + 6) };
}

export function looksLikeIngestKey(s: string): boolean {
  return /^pulse_[A-Za-z0-9_-]{32}$/.test(s);
}

/** Pulls the token out of "Authorization: Bearer <token>". */
export function parseBearer(header: string | null | undefined): string | null {
  if (!header) return null;
  const m = /^Bearer\s+(\S+)\s*$/i.exec(header);
  return m ? m[1] : null;
}

export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

// ---- Signed OAuth state cookie ---------------------------------------------

export interface OAuthState {
  state: string;
  verifier: string;
  nonce: string;
  /** Where to send the user after sign-in (a same-site path). */
  next: string;
  /** Expiry, ms since epoch. */
  exp: number;
}

export function signPayload(payload: object, secret: string): string {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = createHmac('sha256', secret).update(body).digest('base64url');
  return `${body}.${sig}`;
}

export function verifyPayload<T>(token: string | null | undefined, secret: string): T | null {
  if (!token) return null;
  const dot = token.lastIndexOf('.');
  if (dot <= 0) return null;
  const body = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expected = createHmac('sha256', secret).update(body).digest('base64url');
  if (!safeEqual(sig, expected)) return null;
  try {
    return JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as T;
  } catch {
    return null;
  }
}

export function newOAuthState(next: string, now = Date.now()): OAuthState {
  return {
    state: randomToken(24),
    verifier: randomToken(48),
    nonce: randomToken(24),
    next: safeNextPath(next),
    exp: now + OAUTH_TTL_MS,
  };
}

/** PKCE S256 code challenge (RFC 7636). */
export function pkceChallenge(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url');
}

/**
 * Only same-site paths are allowed as a post-sign-in destination, so the
 * sign-in flow can't be used to bounce someone to another site.
 */
export function safeNextPath(next: string | null | undefined): string {
  if (!next || typeof next !== 'string') return '/';
  if (!next.startsWith('/') || next.startsWith('//') || next.startsWith('/\\')) return '/';
  if (/[\r\n]/.test(next)) return '/';
  if (next.startsWith('/api/auth') || next.startsWith('/login')) return '/';
  return next;
}

// ---- Google OAuth / OpenID Connect -----------------------------------------

export const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
export const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const GOOGLE_ISSUERS = new Set(['accounts.google.com', 'https://accounts.google.com']);

export function callbackUrl(publicUrl: string): string {
  return `${publicUrl}/api/auth/google/callback`;
}

export function buildGoogleAuthUrl(opts: {
  clientId: string;
  redirectUri: string;
  state: string;
  nonce: string;
  codeChallenge: string;
}): string {
  const u = new URL(GOOGLE_AUTH_URL);
  u.searchParams.set('client_id', opts.clientId);
  u.searchParams.set('redirect_uri', opts.redirectUri);
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('scope', 'openid email profile');
  u.searchParams.set('state', opts.state);
  u.searchParams.set('nonce', opts.nonce);
  u.searchParams.set('code_challenge', opts.codeChallenge);
  u.searchParams.set('code_challenge_method', 'S256');
  u.searchParams.set('prompt', 'select_account');
  return u.toString();
}

export interface GoogleIdentity {
  sub: string;
  email: string;
  name: string | null;
  picture: string | null;
}

/** Decodes a JWT's claims without checking its signature. */
export function decodeJwtClaims(jwt: string): Record<string, unknown> | null {
  const parts = jwt.split('.');
  if (parts.length !== 3) return null;
  try {
    const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    return claims && typeof claims === 'object' ? claims : null;
  } catch {
    return null;
  }
}

export type IdTokenCheck = { ok: true; identity: GoogleIdentity } | { ok: false; reason: string };

/**
 * Checks the ID token's claims. The token comes straight from Google's token
 * endpoint over TLS in exchange for our code, so per OpenID Connect Core
 * §3.1.3.7 the TLS connection stands in for a signature check; the claims
 * still have to match this app, this sign-in and the current time.
 */
export function validateIdTokenClaims(
  claims: Record<string, unknown> | null,
  opts: { clientId: string; nonce: string; allowedEmailDomains?: string[]; now?: number },
): IdTokenCheck {
  if (!claims) return { ok: false, reason: 'unreadable-token' };
  const now = Math.floor((opts.now ?? Date.now()) / 1000);
  if (!GOOGLE_ISSUERS.has(String(claims.iss))) return { ok: false, reason: 'wrong-issuer' };
  const aud = claims.aud;
  const audOk = Array.isArray(aud) ? aud.includes(opts.clientId) : aud === opts.clientId;
  if (!audOk) return { ok: false, reason: 'wrong-audience' };
  if (typeof claims.exp !== 'number' || claims.exp < now - 60) return { ok: false, reason: 'expired' };
  if (claims.nonce !== opts.nonce) return { ok: false, reason: 'wrong-nonce' };
  if (typeof claims.sub !== 'string' || !claims.sub) return { ok: false, reason: 'no-subject' };
  if (typeof claims.email !== 'string' || !claims.email) return { ok: false, reason: 'no-email' };
  if (claims.email_verified !== true && claims.email_verified !== 'true') {
    return { ok: false, reason: 'email-not-verified' };
  }
  const email = claims.email.toLowerCase();
  const domains = opts.allowedEmailDomains ?? [];
  if (domains.length > 0) {
    const domain = email.split('@')[1] ?? '';
    if (!domains.includes(domain)) return { ok: false, reason: 'domain-not-allowed' };
  }
  return {
    ok: true,
    identity: {
      sub: claims.sub,
      email,
      name: typeof claims.name === 'string' ? claims.name : null,
      picture: typeof claims.picture === 'string' ? claims.picture : null,
    },
  };
}

// ---- Request checks ---------------------------------------------------------

/**
 * Cookie-authenticated writes must come from the app's own pages. Browsers
 * send Origin on cross-site fetches and form posts, so a mismatch means
 * another site is trying to act with the user's cookie.
 */
export function isSameOrigin(originHeader: string | null | undefined, publicUrl: string): boolean {
  if (!originHeader) return false;
  try {
    return new URL(originHeader).origin === new URL(publicUrl).origin;
  } catch {
    return false;
  }
}

export type Role = 'owner' | 'member';

export interface Membership {
  site_id: string;
  role: Role;
}

export type SiteDecision =
  | { ok: true; siteId: string; role: Role }
  | { ok: false; status: 401 | 403 | 409; error: string };

/**
 * Which site a dashboard request reads and writes.
 *
 * Self-hosted: always the default site, no sign-in.
 * Hosted: the user must be signed in; the site is the one they picked (cookie
 * or ?site=), falling back to their first site, and they must belong to it.
 */
export function decideSite(input: {
  mode: PulseMode;
  userId: string | null;
  requestedSiteId: string | null;
  memberships: Membership[];
  needOwner?: boolean;
}): SiteDecision {
  if (input.mode === 'self-hosted') return { ok: true, siteId: DEFAULT_SITE_ID, role: 'owner' };
  if (!input.userId) return { ok: false, status: 401, error: 'sign-in-required' };
  if (input.memberships.length === 0) return { ok: false, status: 409, error: 'no-site' };
  let m: Membership | undefined;
  if (input.requestedSiteId) {
    m = input.memberships.find((x) => x.site_id === input.requestedSiteId);
    if (!m) return { ok: false, status: 403, error: 'not-a-member' };
  } else {
    m = input.memberships[0];
  }
  if (input.needOwner && m.role !== 'owner') return { ok: false, status: 403, error: 'owner-only' };
  return { ok: true, siteId: m.site_id, role: m.role };
}

export function cleanSiteName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const s = raw.replace(/\s+/g, ' ').trim();
  if (s.length < 1 || s.length > 80) return null;
  return s;
}
