// POST /api/auth/logout — ends the session and returns to the sign-in page.
import { NextRequest, NextResponse } from 'next/server';
import { SESSION_COOKIE, SITE_COOKIE, isSameOrigin } from '@/lib/hosted/core';
import { hostedConfigOrThrow, isHosted } from '@/lib/hosted/context';
import { deleteSession } from '@/lib/hosted/store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest) {
  if (!isHosted()) return NextResponse.json({ ok: false, error: 'not-hosted' }, { status: 404 });
  const config = hostedConfigOrThrow();
  if (!isSameOrigin(req.headers.get('origin'), config.publicUrl)) {
    return NextResponse.json({ ok: false, error: 'cross-origin' }, { status: 403 });
  }
  await deleteSession(req.cookies.get(SESSION_COOKIE)?.value);
  // 303 so the browser follows with a GET after the form POST.
  const res = NextResponse.redirect(`${config.publicUrl}/login`, 303);
  res.cookies.set(SESSION_COOKIE, '', { path: '/', maxAge: 0 });
  res.cookies.set(SITE_COOKIE, '', { path: '/', maxAge: 0 });
  return res;
}
