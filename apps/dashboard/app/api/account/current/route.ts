// POST /api/account/current — { site_id } switches which site the dashboard shows.
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { SITE_COOKIE } from '@/lib/hosted/core';
import { accountUser, hostedConfigOrThrow, isResponse, json, roleOn } from '@/lib/hosted/context';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const Schema = z.object({ site_id: z.string().min(1).max(64) });

export async function POST(req: NextRequest) {
  const user = await accountUser(req, { write: true });
  if (isResponse(user)) return user;
  const parsed = Schema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return json(400, { error: 'validation' });
  const role = await roleOn(user, parsed.data.site_id);
  if (isResponse(role)) return role;
  const res = NextResponse.json({ ok: true });
  res.cookies.set(SITE_COOKIE, parsed.data.site_id, {
    httpOnly: true,
    secure: hostedConfigOrThrow().publicUrl.startsWith('https:'),
    sameSite: 'lax',
    path: '/',
    maxAge: 365 * 24 * 60 * 60,
  });
  return res;
}
