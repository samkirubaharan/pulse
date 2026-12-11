// Request helpers that every API route uses to find out which site it is
// working on. In self-hosted mode they always answer with the default site
// and never ask anyone to sign in.
import { NextRequest, NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import {
  DEFAULT_SITE_ID,
  SESSION_COOKIE,
  SITE_COOKIE,
  decideSite,
  isSameOrigin,
  parseBearer,
  parseMode,
  readHostedConfig,
  safeEqual,
  type HostedConfig,
  type PulseMode,
  type Role,
} from './core';
import { membershipsFor, siteForIngestKey, userForSession, type User } from './store';

export function pulseMode(): PulseMode {
  return parseMode(process.env.PULSE_MODE);
}

export function isHosted(): boolean {
  return pulseMode() === 'hosted';
}

/** The hosted settings, or an error naming what is missing. */
export function hostedConfigOrThrow(): HostedConfig {
  const r = readHostedConfig(process.env);
  if (!r.ok) {
    const parts = [
      r.missing.length ? `missing ${r.missing.join(', ')}` : '',
      ...r.problems,
    ].filter(Boolean);
    throw new Error(`PULSE_MODE=hosted is not fully configured: ${parts.join('; ')}`);
  }
  return r.config;
}

export function json(status: number, body: Record<string, unknown>): NextResponse {
  return NextResponse.json({ ok: false, ...body }, { status });
}

export interface SiteContext {
  siteId: string;
  role: Role;
  user: User | null;
}

/** The signed-in user (hosted mode), or null. */
export async function currentUser(): Promise<User | null> {
  if (!isHosted()) return null;
  return userForSession(cookies().get(SESSION_COOKIE)?.value);
}

/**
 * Resolves the site for a dashboard request. Returns a response to send back
 * instead when the caller isn't allowed.
 *
 * In hosted mode a write must also come from this app's own pages (Origin
 * check), on top of the SameSite=Lax session cookie.
 */
export async function siteContext(
  req: NextRequest | Request | null,
  opts: { write?: boolean; needOwner?: boolean; allowKey?: boolean } = {},
): Promise<SiteContext | NextResponse> {
  const mode = pulseMode();
  if (mode === 'self-hosted') return { siteId: DEFAULT_SITE_ID, role: 'owner', user: null };

  const config = hostedConfigOrThrow();

  // Scripts such as the eval runner can't sign in with Google; routes that
  // allow it accept the site's ingest key instead of a session.
  const bearer = req ? parseBearer(req.headers.get('authorization')) : null;
  if (opts.allowKey && bearer && !opts.needOwner) {
    const siteId = await siteForIngestKey(bearer);
    if (!siteId) return json(401, { error: 'bad-ingest-key' });
    return { siteId, role: 'member', user: null };
  }

  if (opts.write && req && !isSameOrigin(req.headers.get('origin'), config.publicUrl)) {
    return json(403, { error: 'cross-origin' });
  }
  const user = await currentUser();
  const memberships = user ? await membershipsFor(user.id) : [];
  const explicit = req ? new URL(req.url).searchParams.get('site') : null;
  const requested = explicit ?? cookies().get(SITE_COOKIE)?.value ?? null;
  let decision = decideSite({
    mode,
    userId: user?.id ?? null,
    requestedSiteId: requested,
    memberships,
    needOwner: opts.needOwner,
  });
  // A stale site cookie (site deleted, access removed) falls back to the
  // user's first site rather than locking them out. An explicit ?site= that
  // isn't theirs is still refused.
  if (!decision.ok && decision.error === 'not-a-member' && !explicit) {
    decision = decideSite({ mode, userId: user?.id ?? null, requestedSiteId: null, memberships, needOwner: opts.needOwner });
  }
  if (!decision.ok) return json(decision.status, { error: decision.error });
  return { siteId: decision.siteId, role: decision.role, user };
}

/**
 * Resolves the site for an ingestion request (POST /api/spans) from its
 * bearer key.
 *
 * Hosted: the key must be a live ingest key; it decides the site.
 * Self-hosted: open as before, unless PULSE_INGEST_KEY is set, in which case
 * the request must carry that key.
 */
export async function ingestSite(req: Request): Promise<string | NextResponse> {
  const token = parseBearer(req.headers.get('authorization'));
  if (!isHosted()) {
    const required = process.env.PULSE_INGEST_KEY;
    if (required && !(token && safeEqual(token, required))) return json(401, { error: 'bad-ingest-key' });
    return DEFAULT_SITE_ID;
  }
  if (!token) return json(401, { error: 'missing-ingest-key' });
  const siteId = await siteForIngestKey(token);
  if (!siteId) return json(401, { error: 'bad-ingest-key' });
  return siteId;
}

export function isResponse(x: unknown): x is NextResponse {
  return x instanceof NextResponse;
}

/**
 * For the account routes: the signed-in user, or a response to send back.
 * These routes exist only in hosted mode.
 */
export async function accountUser(req: Request, opts: { write?: boolean } = {}): Promise<User | NextResponse> {
  if (!isHosted()) return json(404, { error: 'not-hosted' });
  const config = hostedConfigOrThrow();
  if (opts.write && !isSameOrigin(req.headers.get('origin'), config.publicUrl)) {
    return json(403, { error: 'cross-origin' });
  }
  const user = await currentUser();
  if (!user) return json(401, { error: 'sign-in-required' });
  return user;
}

/** The user's role on a site, or a 403/404 response. */
export async function roleOn(user: User, siteId: string, needOwner = false): Promise<Role | NextResponse> {
  const m = (await membershipsFor(user.id)).find((x) => x.site_id === siteId);
  if (!m) return json(404, { error: 'no-such-site' });
  if (needOwner && m.role !== 'owner') return json(403, { error: 'owner-only' });
  return m.role;
}
