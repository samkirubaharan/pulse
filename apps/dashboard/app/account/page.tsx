// /account — the signed-in user's profile, sites and ingest keys (hosted mode).
import { redirect } from 'next/navigation';
import { isHosted } from '@/lib/hosted/context';
import AccountPanel from '@/components/AccountPanel';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export default function AccountPage({ searchParams }: { searchParams: { welcome?: string } }) {
  if (!isHosted()) redirect('/');
  return <AccountPanel welcome={searchParams.welcome === '1'} />;
}
