// GET /api/auth/google/callback — Google sends the user back here.
//
// Checks the signed state cookie, swaps the code (with the PKCE verifier) for
// tokens at Google's token endpoint, checks the ID token's claims, then finds
// or creates the user and starts a session.
import { NextRequest, NextResponse } from 'next/server';
import {
  GOOGLE_TOKEN_URL,
  OAUTH_COOKIE,
  SESSION_COOKIE,
  callbackUrl,
  decodeJwtClaims,
  safeEqual,
  validateIdTokenClaims,
  verifyPayload,
  type OAuthState,
} from '@/lib/hosted/core';
import { hostedConfigOrThrow, isHosted } from '@/lib/hosted/context';
import { createSession, membershipsFor, upsertGoogleUser } from '@/lib/hosted/store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function fail(publicUrl: string, reason: string): NextResponse {
  const res = NextResponse.redirect(`${publicUrl}/login?error=${encodeURIComponent(reason)}`);
  res.cookies.set(OAUTH_COOKIE, '', { path: '/api/auth/google', maxAge: 0 });
  return res;
}

export async function GET(req: NextRequest) {
  if (!isHosted()) return NextResponse.json({ ok: false, error: 'not-hosted' }, { status: 404 });
  const config = hostedConfigOrThrow();
  const params = req.nextUrl.searchParams;

  if (params.get('error')) return fail(config.publicUrl, 'cancelled');

  const st = verifyPayload<OAuthState>(req.cookies.get(OAUTH_COOKIE)?.value, config.sessionSecret);
  const code = params.get('code');
  const state = params.get('state');
  if (!st || !code || !state || !safeEqual(state, st.state)) return fail(config.publicUrl, 'state');
  if (Date.now() > st.exp) return fail(config.publicUrl, 'expired');

  let idToken: string | undefined;
  try {
    const tokenRes = await fetch(GOOGLE_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code,
        client_id: config.googleClientId,
        client_secret: config.googleClientSecret,
        redirect_uri: callbackUrl(config.publicUrl),
        grant_type: 'authorization_code',
        code_verifier: st.verifier,
      }),
      cache: 'no-store',
    });
    if (!tokenRes.ok) return fail(config.publicUrl, 'token');
    idToken = ((await tokenRes.json()) as { id_token?: string }).id_token;
  } catch {
    return fail(config.publicUrl, 'token');
  }
  if (!idToken) return fail(config.publicUrl, 'token');

  const check = validateIdTokenClaims(decodeJwtClaims(idToken), {
    clientId: config.googleClientId,
    nonce: st.nonce,
    allowedEmailDomains: config.allowedEmailDomains,
  });
  if (!check.ok) return fail(config.publicUrl, check.reason);

  const user = await upsertGoogleUser(check.identity);
  const session = await createSession(user.id);
  const hasSite = (await membershipsFor(user.id)).length > 0;
  const dest = hasSite ? st.next : '/account?welcome=1';

  const res = NextResponse.redirect(`${config.publicUrl}${dest}`);
  res.cookies.set(OAUTH_COOKIE, '', { path: '/api/auth/google', maxAge: 0 });
  res.cookies.set(SESSION_COOKIE, session.token, {
    httpOnly: true,
    secure: config.publicUrl.startsWith('https:'),
    sameSite: 'lax',
    path: '/',
    expires: session.expires,
  });
  return res;
}
