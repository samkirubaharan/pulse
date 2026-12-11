// /traces/latest — resolves to the most recent trace in the current site and
// redirects. Lets the Debug nav link always be clickable even when the user
// hasn't come in from an alert.
import { redirect } from 'next/navigation';
import { latestTraceId } from '@/lib/db';
import { siteContext, isResponse } from '@/lib/hosted/context';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export default async function LatestTracePage() {
  const ctx = await siteContext(null);
  if (isResponse(ctx)) redirect(ctx.status === 401 ? '/login' : '/account');
  const id = await latestTraceId(ctx.siteId);
  if (!id) redirect('/alerts');
  redirect(`/traces/${id}`);
}
