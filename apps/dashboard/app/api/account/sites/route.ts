// POST /api/account/sites — { name } creates a site owned by the signed-in
// user, makes it current, and returns it with its first ingest key. The full
// key is in this response only; Pulse keeps just its hash.
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { SITE_COOKIE, cleanSiteName } from '@/lib/hosted/core';
import { accountUser, hostedConfigOrThrow, isResponse, json } from '@/lib/hosted/context';
import { createIngestKey, createSite, membershipsFor } from '@/lib/hosted/store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Keeps one account from filling the shared database with empty sites. */
const MAX_SITES_PER_USER = 20;

const Schema = z.object({ name: z.string() });

export async function POST(req: NextRequest) {
  const user = await accountUser(req, { write: true });
  if (isResponse(user)) return user;
  const parsed = Schema.safeParse(await req.json().catch(() => null));
  const name = parsed.success ? cleanSiteName(parsed.data.name) : null;
  if (!name) return json(400, { error: 'name-required' });
  const owned = (await membershipsFor(user.id)).filter((m) => m.role === 'owner').length;
  if (owned >= MAX_SITES_PER_USER) return json(409, { error: 'too-many-sites' });

  const site = await createSite(user.id, name);
  const { key, row } = await createIngestKey(site.id, 'default');
  const res = NextResponse.json({ ok: true, site: { ...site, keys: [row] }, ingest_key: key });
  res.cookies.set(SITE_COOKIE, site.id, {
    httpOnly: true,
    secure: hostedConfigOrThrow().publicUrl.startsWith('https:'),
    sameSite: 'lax',
    path: '/',
    maxAge: 365 * 24 * 60 * 60,
  });
  return res;
}
