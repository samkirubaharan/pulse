// In hosted mode, sends people who aren't signed in to /login before any page
// renders. This only looks for the session cookie; every API route checks the
// session (or ingest key) itself, so API requests pass straight through.
// Self-hosted mode does nothing here.
import { NextRequest, NextResponse } from 'next/server';

const PUBLIC_PAGES = ['/login'];

export function middleware(req: NextRequest) {
  if ((process.env.PULSE_MODE ?? '').trim().toLowerCase() !== 'hosted') return NextResponse.next();
  const { pathname, search } = req.nextUrl;
  if (pathname.startsWith('/api/') || PUBLIC_PAGES.includes(pathname)) return NextResponse.next();
  if (req.cookies.get('pulse_session')?.value) return NextResponse.next();
  const url = req.nextUrl.clone();
  url.pathname = '/login';
  url.search = `?next=${encodeURIComponent(pathname + search)}`;
  return NextResponse.redirect(url);
}

export const config = {
  matcher: ['/((?!_next/|icon.svg|favicon.ico).*)'],
};
