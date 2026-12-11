// GET    /api/account — the signed-in user, their sites, each site's keys, and
//                       which site is current. Hosted mode only.
// DELETE /api/account — deletes the user and every site they own, with its data.
import { NextRequest, NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { SESSION_COOKIE, SITE_COOKIE } from '@/lib/hosted/core';
import { accountUser, isResponse } from '@/lib/hosted/context';
import { deleteUser, listIngestKeys, sitesFor } from '@/lib/hosted/store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  const user = await accountUser(req);
  if (isResponse(user)) return user;
  const sites = await sitesFor(user.id);
  const withKeys = await Promise.all(
    sites.map(async (s) => ({ ...s, keys: s.role === 'owner' ? await listIngestKeys(s.id) : [] })),
  );
  const cookieSite = cookies().get(SITE_COOKIE)?.value;
  const current = sites.find((s) => s.id === cookieSite)?.id ?? sites[0]?.id ?? null;
  return NextResponse.json({
    ok: true,
    user: { id: user.id, email: user.email, name: user.name, picture: user.picture, created_at: user.created_at },
    sites: withKeys,
    current_site_id: current,
  });
}

export async function DELETE(req: NextRequest) {
  const user = await accountUser(req, { write: true });
  if (isResponse(user)) return user;
  await deleteUser(user.id);
  const res = NextResponse.json({ ok: true });
  res.cookies.set(SESSION_COOKIE, '', { path: '/', maxAge: 0 });
  res.cookies.set(SITE_COOKIE, '', { path: '/', maxAge: 0 });
  return res;
}
