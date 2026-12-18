'use client';

// AccountPanel — hosted mode's account page: profile, sites, ingest keys.
//
// A site is one application whose spans flow into Pulse. Each site has its
// own ingest keys; whatever is sent with a site's key shows up only in that
// site's Observe / Alerts / Debug / Verify tabs.
import { useCallback, useEffect, useState } from 'react';

interface KeyRow {
  id: string;
  display_prefix: string;
  label: string | null;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}
interface SiteRow {
  id: string;
  name: string;
  role: 'owner' | 'member';
  created_at: string;
  keys: KeyRow[];
}
interface AccountBody {
  user: { id: string; email: string; name: string | null; picture: string | null; created_at: string };
  sites: SiteRow[];
  current_site_id: string | null;
}

const fmt = (iso: string | null) => {
  if (!iso) return '—';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString();
};

async function call(url: string, method: string, body?: unknown) {
  const res = await fetch(url, {
    method,
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((json as any).error ?? `HTTP ${res.status}`);
  return json as any;
}

function NewKeyNotice({ siteName, keyValue, onClose }: { siteName: string; keyValue: string; onClose: () => void }) {
  const origin = typeof window === 'undefined' ? '' : window.location.origin;
  const env = `DASHBOARD_URL=${origin}\nPULSE_API_KEY=${keyValue}`;
  const otel = `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=${origin}/api/otlp/v1/traces\nOTEL_EXPORTER_OTLP_TRACES_PROTOCOL=http/protobuf\nOTEL_EXPORTER_OTLP_HEADERS=Authorization=Bearer%20${keyValue}`;
  const curl = `curl -X POST ${origin}/api/spans \\\n  -H "Authorization: Bearer ${keyValue}" \\\n  -H "Content-Type: application/json" \\\n  -d '{"spans": []}'`;
  return (
    <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-4 text-sm">
      <div className="flex items-start justify-between gap-4">
        <div>
          <div className="font-semibold text-emerald-900">New ingest key for {siteName}</div>
          <p className="mt-1 text-emerald-800">
            Copy it now. Pulse keeps only a fingerprint of it, so it can’t be shown again. If it’s lost,
            make a new one and revoke this one.
          </p>
        </div>
        <button type="button" onClick={onClose} className="text-xs font-medium text-emerald-800 hover:underline">
          Done
        </button>
      </div>
      <p className="mt-3 text-xs font-semibold uppercase tracking-wider text-emerald-900">
        Environment for the Pulse SDK (@pulse/telemetry)
      </p>
      <pre className="mt-1 overflow-x-auto rounded-md bg-white p-3 font-mono text-xs text-gray-800 ring-1 ring-emerald-200">{env}</pre>
      <p className="mt-3 text-xs font-semibold uppercase tracking-wider text-emerald-900">
        Or point your OpenTelemetry exporter at Pulse
      </p>
      <pre className="mt-1 overflow-x-auto rounded-md bg-white p-3 font-mono text-xs text-gray-800 ring-1 ring-emerald-200">{otel}</pre>
      <p className="mt-3 text-xs font-semibold uppercase tracking-wider text-emerald-900">Or send spans over HTTP</p>
      <pre className="mt-1 overflow-x-auto rounded-md bg-white p-3 font-mono text-xs text-gray-800 ring-1 ring-emerald-200">{curl}</pre>
      <button
        type="button"
        onClick={() => navigator.clipboard?.writeText(keyValue)}
        className="mt-3 rounded-md bg-emerald-700 px-3 py-1.5 text-xs font-medium text-white hover:bg-emerald-800"
      >
        Copy key
      </button>
    </div>
  );
}

export default function AccountPanel({ welcome }: { welcome: boolean }) {
  const [data, setData] = useState<AccountBody | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [newSiteName, setNewSiteName] = useState('');
  const [freshKey, setFreshKey] = useState<{ siteName: string; key: string } | null>(null);

  const load = useCallback(async () => {
    try {
      setData((await call('/api/account', 'GET')) as AccountBody);
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  if (!data) {
    return (
      <div className="rounded-xl border border-gray-200 bg-white p-6 text-sm text-gray-500">
        {error ? `Couldn’t load your account (${error}).` : 'Loading your account…'}
      </div>
    );
  }

  const { user, sites, current_site_id } = data;

  return (
    <div className="mx-auto max-w-3xl space-y-6">
      {welcome && sites.length === 0 && (
        <div className="rounded-xl border border-sky-200 bg-sky-50 p-4 text-sm text-sky-900">
          Welcome to Pulse. Add the site or application you want to watch, and you’ll get a key to send its
          spans with. You can also load demo data to look around first.
        </div>
      )}

      {error && (
        <p role="alert" className="rounded-md bg-rose-50 px-3 py-2 text-sm text-rose-700 ring-1 ring-rose-200">
          That didn’t work ({error}).
        </p>
      )}

      {freshKey && (
        <NewKeyNotice siteName={freshKey.siteName} keyValue={freshKey.key} onClose={() => setFreshKey(null)} />
      )}

      {/* Profile */}
      <section className="rounded-xl border border-gray-200 bg-white p-5">
        <div className="flex items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            {user.picture ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={user.picture} alt="" referrerPolicy="no-referrer" className="h-10 w-10 rounded-full" />
            ) : null}
            <div>
              <div className="text-sm font-semibold text-gray-900">{user.name ?? user.email}</div>
              <div className="text-xs text-gray-500">{user.email} · signed in with Google</div>
            </div>
          </div>
          <form action="/api/auth/logout" method="post">
            <button type="submit" className="rounded-md border border-gray-300 px-3 py-1.5 text-xs font-medium text-gray-700 hover:bg-gray-50">
              Sign out
            </button>
          </form>
        </div>
      </section>

      {/* Sites */}
      <section className="rounded-xl border border-gray-200 bg-white p-5">
        <h2 className="text-sm font-semibold text-gray-900">Your sites</h2>
        <p className="mt-1 text-xs text-gray-500">
          Each site is one application sending spans to Pulse. Its data is kept apart from every other site.
        </p>

        <ul className="mt-4 divide-y divide-gray-100">
          {sites.map((s) => {
            const current = s.id === current_site_id;
            const live = s.keys.filter((k) => !k.revoked_at);
            return (
              <li key={s.id} className="py-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="text-sm font-medium text-gray-900">{s.name}</span>
                    {current && (
                      <span className="rounded-full bg-sky-50 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-sky-700 ring-1 ring-sky-200">
                        Showing
                      </span>
                    )}
                    {s.role !== 'owner' && <span className="text-[11px] text-gray-500">member</span>}
                  </div>
                  <div className="flex flex-wrap gap-2 text-xs">
                    {!current && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => run(async () => void (await call('/api/account/current', 'POST', { site_id: s.id })))}
                        className="rounded-md border border-gray-300 px-2.5 py-1 font-medium text-gray-700 hover:bg-gray-50"
                      >
                        Show this site
                      </button>
                    )}
                    {current && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() =>
                          run(async () => {
                            await call('/api/dev/seed', 'POST');
                          })
                        }
                        className="rounded-md border border-gray-300 px-2.5 py-1 font-medium text-gray-700 hover:bg-gray-50"
                        title="Adds a few sample traces and alerts to this site"
                      >
                        Load demo data
                      </button>
                    )}
                    {s.role === 'owner' && (
                      <>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() =>
                            run(async () => {
                              const r = await call(`/api/account/sites/${s.id}/keys`, 'POST', {});
                              setFreshKey({ siteName: s.name, key: r.ingest_key });
                            })
                          }
                          className="rounded-md border border-gray-300 px-2.5 py-1 font-medium text-gray-700 hover:bg-gray-50"
                        >
                          New key
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => {
                            const name = window.prompt('New name for this site', s.name);
                            if (name && name.trim() && name !== s.name) {
                              run(async () => void (await call(`/api/account/sites/${s.id}`, 'PATCH', { name })));
                            }
                          }}
                          className="rounded-md border border-gray-300 px-2.5 py-1 font-medium text-gray-700 hover:bg-gray-50"
                        >
                          Rename
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => {
                            if (window.confirm(`Delete “${s.name}” and all of its spans, alerts and eval cases? This can’t be undone.`)) {
                              run(async () => void (await call(`/api/account/sites/${s.id}`, 'DELETE')));
                            }
                          }}
                          className="rounded-md border border-rose-200 px-2.5 py-1 font-medium text-rose-700 hover:bg-rose-50"
                        >
                          Delete
                        </button>
                      </>
                    )}
                  </div>
                </div>

                {s.role === 'owner' && (
                  <table className="mt-3 w-full text-left text-xs">
                    <thead className="text-gray-500">
                      <tr>
                        <th className="py-1 font-medium">Key</th>
                        <th className="py-1 font-medium">Created</th>
                        <th className="py-1 font-medium">Last used</th>
                        <th className="py-1" />
                      </tr>
                    </thead>
                    <tbody className="text-gray-700">
                      {s.keys.length === 0 && (
                        <tr>
                          <td colSpan={4} className="py-1 text-gray-500">No keys yet.</td>
                        </tr>
                      )}
                      {s.keys.map((k) => (
                        <tr key={k.id} className={k.revoked_at ? 'text-gray-400 line-through' : ''}>
                          <td className="py-1 font-mono">
                            {k.display_prefix}…{k.label ? <span className="ml-2 font-sans">({k.label})</span> : null}
                          </td>
                          <td className="py-1">{fmt(k.created_at)}</td>
                          <td className="py-1">{k.revoked_at ? `revoked ${fmt(k.revoked_at)}` : fmt(k.last_used_at)}</td>
                          <td className="py-1 text-right">
                            {!k.revoked_at && (
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => {
                                  const last = live.length === 1 ? ' It’s this site’s only live key, so nothing will be able to send data until you make another.' : '';
                                  if (window.confirm(`Revoke ${k.display_prefix}…? Anything sending with it will be refused.${last}`)) {
                                    run(async () => void (await call(`/api/account/sites/${s.id}/keys/${k.id}`, 'DELETE')));
                                  }
                                }}
                                className="font-medium text-rose-700 hover:underline"
                              >
                                Revoke
                              </button>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </li>
            );
          })}
        </ul>

        <form
          className="mt-4 flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            const name = newSiteName.trim();
            if (!name) return;
            run(async () => {
              const r = await call('/api/account/sites', 'POST', { name });
              setNewSiteName('');
              setFreshKey({ siteName: r.site.name, key: r.ingest_key });
            });
          }}
        >
          <input
            value={newSiteName}
            onChange={(e) => setNewSiteName(e.target.value)}
            placeholder="Site or app name, e.g. Support bot"
            maxLength={80}
            className="flex-1 rounded-md border border-gray-300 px-3 py-1.5 text-sm"
          />
          <button
            type="submit"
            disabled={busy || !newSiteName.trim()}
            className="rounded-md bg-sky-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-sky-700 disabled:opacity-50"
          >
            Add site
          </button>
        </form>
      </section>

      {/* Danger zone */}
      <section className="rounded-xl border border-rose-200 bg-white p-5">
        <h2 className="text-sm font-semibold text-rose-800">Delete account</h2>
        <p className="mt-1 text-xs text-gray-600">
          Removes your account and every site you own, with all of their data. This can’t be undone.
        </p>
        <button
          type="button"
          disabled={busy}
          onClick={() => {
            const typed = window.prompt(`Type your email (${user.email}) to delete your account and all your sites.`);
            if (typed && typed.trim().toLowerCase() === user.email) {
              run(async () => {
                await call('/api/account', 'DELETE');
                window.location.href = '/login';
              });
            }
          }}
          className="mt-3 rounded-md border border-rose-300 px-3 py-1.5 text-xs font-medium text-rose-700 hover:bg-rose-50"
        >
          Delete my account
        </button>
      </section>
    </div>
  );
}
