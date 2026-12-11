// /login — hosted mode's sign-in page. Self-hosted installs never see it.
import { redirect } from 'next/navigation';
import { currentUser, isHosted } from '@/lib/hosted/context';
import { safeNextPath } from '@/lib/hosted/core';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const ERRORS: Record<string, string> = {
  cancelled: 'Sign-in was cancelled. You can try again.',
  state: 'That sign-in link had expired or was opened in another browser. Please try again.',
  expired: 'That sign-in took too long. Please try again.',
  token: 'Google could not confirm the sign-in. Please try again.',
  'email-not-verified': 'Your Google account email isn’t verified yet, so it can’t be used here.',
  'domain-not-allowed': 'This Pulse only accepts accounts from approved email domains.',
};

export default async function LoginPage({
  searchParams,
}: {
  searchParams: { next?: string; error?: string };
}) {
  if (!isHosted()) redirect('/');
  const next = safeNextPath(searchParams.next);
  if (await currentUser()) redirect(next);
  const error = searchParams.error ? ERRORS[searchParams.error] ?? 'Sign-in didn’t work. Please try again.' : null;

  return (
    <div className="mx-auto mt-16 max-w-md rounded-2xl border border-gray-200 bg-white p-8 shadow-sm">
      <h1 className="text-xl font-semibold tracking-tight text-gray-900">Sign in to Pulse</h1>
      <p className="mt-2 text-sm text-gray-600">
        Watch your own LLM application here: sign in, add your site, and send its spans with the key
        you get. Prefer to run it yourself? Pulse is open source and self-hosts with no account.
      </p>
      {error && (
        <p role="alert" className="mt-4 rounded-md bg-rose-50 px-3 py-2 text-sm text-rose-700 ring-1 ring-rose-200">
          {error}
        </p>
      )}
      <a
        href={`/api/auth/google/start?next=${encodeURIComponent(next)}`}
        className="mt-6 inline-flex w-full items-center justify-center gap-3 rounded-lg border border-gray-300 bg-white px-4 py-2.5 text-sm font-medium text-gray-800 shadow-sm transition hover:bg-gray-50"
      >
        <svg className="h-4 w-4" viewBox="0 0 48 48" aria-hidden>
          <path fill="#EA4335" d="M24 9.5c3.5 0 6.6 1.2 9.1 3.6l6.8-6.8C35.8 2.4 30.3 0 24 0 14.6 0 6.6 5.4 2.7 13.3l7.9 6.1C12.5 13.6 17.8 9.5 24 9.5z" />
          <path fill="#4285F4" d="M46.1 24.6c0-1.6-.1-3.1-.4-4.6H24v9h12.4c-.5 2.9-2.2 5.3-4.6 6.9l7.4 5.7c4.3-4 6.9-9.9 6.9-17z" />
          <path fill="#FBBC05" d="M10.6 28.6c-.5-1.4-.8-3-.8-4.6s.3-3.2.8-4.6l-7.9-6.1C1 16.6 0 20.2 0 24s1 7.4 2.7 10.7l7.9-6.1z" />
          <path fill="#34A853" d="M24 48c6.5 0 11.9-2.1 15.9-5.8l-7.4-5.7c-2.1 1.4-4.8 2.3-8.5 2.3-6.2 0-11.5-4.1-13.4-9.9l-7.9 6.1C6.6 42.6 14.6 48 24 48z" />
        </svg>
        Sign in with Google
      </a>
    </div>
  );
}
