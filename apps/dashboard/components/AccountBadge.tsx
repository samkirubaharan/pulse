// Header badge in hosted mode: which site is showing, and the way to the
// account page. Renders nothing in self-hosted mode or when signed out.
import Link from 'next/link';
import { cookies } from 'next/headers';
import { SITE_COOKIE } from '@/lib/hosted/core';
import { currentUser, isHosted } from '@/lib/hosted/context';
import { sitesFor } from '@/lib/hosted/store';

export default async function AccountBadge() {
  if (!isHosted()) return null;
  const user = await currentUser();
  if (!user) return null;
  const sites = await sitesFor(user.id);
  const cookieSite = cookies().get(SITE_COOKIE)?.value;
  const site = sites.find((s) => s.id === cookieSite) ?? sites[0];
  return (
    <Link
      href="/account"
      className="ml-3 inline-flex items-center gap-2 rounded-full border border-gray-200 bg-white py-1 pl-1 pr-3 text-xs font-medium text-gray-700 hover:bg-gray-50"
      title={user.email}
    >
      {user.picture ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={user.picture} alt="" referrerPolicy="no-referrer" className="h-6 w-6 rounded-full" />
      ) : (
        <span className="inline-flex h-6 w-6 items-center justify-center rounded-full bg-sky-100 text-sky-700">
          {(user.name ?? user.email).slice(0, 1).toUpperCase()}
        </span>
      )}
      <span className="max-w-[12rem] truncate">{site ? site.name : 'Add a site'}</span>
    </Link>
  );
}
