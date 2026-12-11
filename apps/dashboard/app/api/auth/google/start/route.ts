// GET /api/auth/google/start?next=/path — begins Google sign-in (hosted mode).
//
// Uses the authorization-code flow with PKCE. The state, PKCE verifier and
// nonce travel in a short-lived signed cookie, so nothing is stored until the
// user comes back.
import { NextRequest, NextResponse } from 'next/server';
import {
  OAUTH_COOKIE,
  OAUTH_TTL_MS,
  buildGoogleAuthUrl,
  callbackUrl,
  newOAuthState,
  pkceChallenge,
  signPayload,
} from '@/lib/hosted/core';
import { hostedConfigOrThrow, isHosted } from '@/lib/hosted/context';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  if (!isHosted()) return NextResponse.json({ ok: false, error: 'not-hosted' }, { status: 404 });
  const config = hostedConfigOrThrow();
  const st = newOAuthState(req.nextUrl.searchParams.get('next') ?? '/');
  const res = NextResponse.redirect(
    buildGoogleAuthUrl({
      clientId: config.googleClientId,
      redirectUri: callbackUrl(config.publicUrl),
      state: st.state,
      nonce: st.nonce,
      codeChallenge: pkceChallenge(st.verifier),
    }),
  );
  res.cookies.set(OAUTH_COOKIE, signPayload(st, config.sessionSecret), {
    httpOnly: true,
    secure: config.publicUrl.startsWith('https:'),
    sameSite: 'lax',
    path: '/api/auth/google',
    maxAge: Math.floor(OAUTH_TTL_MS / 1000),
  });
  return res;
}
