'use client';

// Digest — the day's agent behaviour, written out.
//
// Observe is for whoever has the dashboard open. The digest is for whoever
// didn't: a product person reading it with their coffee, or a developer back
// from a day of meetings. Once a day Pulse writes down what changed, what
// moved, and what to look at, in that order. Stored digests can be paged by
// day and copied out as Markdown.

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import type { Digest, DigestVerdict } from '@/lib/digest';

interface DigestResponse {
  digest: Digest | null;
  days: { day: string; verdict: string; headline: string }[];
  stored: boolean;
}

const VERDICT: Record<DigestVerdict, { label: string; chip: string }> = {
  quiet: { label: 'Quiet', chip: 'bg-gray-100 text-gray-600 ring-gray-200' },
  steady: { label: 'Steady', chip: 'bg-emerald-50 text-emerald-700 ring-emerald-200' },
  watch: { label: 'Watch', chip: 'bg-amber-50 text-amber-700 ring-amber-200' },
  your_change: { label: 'Your change', chip: 'bg-violet-50 text-violet-700 ring-violet-200' },
  provider_change: { label: 'Provider change', chip: 'bg-amber-50 text-amber-800 ring-amber-300' },
  silent_drift: { label: 'Silent drift', chip: 'bg-rose-50 text-rose-700 ring-rose-200' },
};

const SEVERITY_CHIP: Record<string, string> = {
  info: 'bg-gray-100 text-gray-600',
  warn: 'bg-amber-50 text-amber-700',
  critical: 'bg-rose-50 text-rose-700',
};

function fmt(x: number | null): string {
  if (x == null) return '–';
  const d = Math.abs(x) >= 100 ? 0 : Math.abs(x) >= 10 ? 1 : 2;
  return String(Number(x.toFixed(d)));
}

function sigma(x: number | null): string {
  if (x == null) return 'no band';
  return `${x > 0 ? '+' : ''}${fmt(x)}σ`;
}

function pct(x: number | null): string {
  if (x == null) return '–';
  const p = Math.round(x * 100);
  return `${p > 0 ? '+' : ''}${p}%`;
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="rounded-xl border border-gray-200 bg-white p-5">
      <h2 className="mb-3 text-sm font-semibold uppercase tracking-wider text-gray-500">{title}</h2>
      {children}
    </section>
  );
}

export default function DigestPage() {
  const [data, setData] = useState<DigestResponse | null>(null);
  const [day, setDay] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const load = useCallback(async (d: string | null) => {
    setError(null);
    const url = d ? `/api/digest?day=${encodeURIComponent(d)}` : '/api/digest';
    const res = await fetch(url, { cache: 'no-store' });
    const body = (await res.json().catch(() => null)) as DigestResponse | null;
    if (!body) {
      setError('Pulse could not load the digest.');
      return;
    }
    setData(body);
  }, []);

  useEffect(() => {
    void load(day);
  }, [day, load]);

  const writeNow = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch('/api/digest', { method: 'POST' });
      const body = await res.json().catch(() => null);
      if (!res.ok || !body?.digest) {
        setError(body?.error === 'no spans in the last 48 hours'
          ? 'There are no spans in the last 48 hours to write about.'
          : 'Pulse could not write the digest.');
        return;
      }
      setDay(null);
      setData(body as DigestResponse);
    } finally {
      setBusy(false);
    }
  };

  const copy = async () => {
    if (!data?.digest) return;
    try {
      await navigator.clipboard.writeText(data.digest.markdown);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      setError('Copying needs clipboard access in this browser.');
    }
  };

  const d = data?.digest ?? null;
  const v = d ? VERDICT[d.verdict] : null;

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-gray-900">Digest</h1>
          <p className="mt-1 max-w-3xl text-sm text-gray-500">
            The last 24 hours of agent behaviour, written out once a day: what changed, what
            moved, and what to look at. For whoever wasn&apos;t watching the dashboard.
          </p>
        </div>
        <div className="flex items-center gap-2">
          {data && data.days.length > 0 && (
            <select
              aria-label="Digest day"
              className="rounded-md border border-gray-300 bg-white px-2 py-1.5 text-sm"
              value={day ?? ''}
              onChange={(e) => setDay(e.target.value || null)}
            >
              <option value="">Latest</option>
              {data.days.map((x) => (
                <option key={x.day} value={x.day}>
                  {x.day} · {VERDICT[x.verdict as DigestVerdict]?.label ?? x.verdict}
                </option>
              ))}
            </select>
          )}
          <button
            type="button"
            onClick={copy}
            disabled={!d}
            className="rounded-md border border-gray-300 bg-white px-3 py-1.5 text-sm font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50"
          >
            {copied ? 'Copied' : 'Copy Markdown'}
          </button>
          <button
            type="button"
            onClick={writeNow}
            disabled={busy}
            className="rounded-md bg-sky-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-sky-700 disabled:opacity-50"
          >
            {busy ? 'Writing…' : 'Write it now'}
          </button>
        </div>
      </div>

      {error && (
        <div className="rounded-md border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-700">
          {error}
        </div>
      )}

      {!data && <div className="h-64 animate-pulse rounded-xl border border-gray-200 bg-white" />}

      {data && !d && (
        <div className="rounded-xl border border-gray-200 bg-white p-6 text-sm text-gray-500">
          No digest stored for that day.
        </div>
      )}

      {d && v && (
        <>
          <section className="rounded-xl border border-gray-200 bg-white p-5">
            <div className="flex flex-wrap items-center gap-2 text-xs text-gray-500">
              <span className={`rounded-full px-2 py-0.5 font-medium ring-1 ${v.chip}`}>{v.label}</span>
              <span>{d.day}</span>
              {!data?.stored && <span>· composed just now, not stored yet</span>}
            </div>
            <p className="mt-3 text-lg font-semibold text-gray-900">{d.headline}</p>
            {d.summary.length > 0 && (
              <div className="mt-2 space-y-1 text-sm text-gray-700">
                {d.summary.map((s, i) => (
                  <p key={i}>{s}</p>
                ))}
              </div>
            )}
          </section>

          {d.look_at.length > 0 && (
            <Section title="Look at">
              <ol className="list-decimal space-y-2 pl-5 text-sm text-gray-800">
                {d.look_at.map((l, i) => (
                  <li key={i}>{l}</li>
                ))}
              </ol>
            </Section>
          )}

          {d.traffic.calls > 0 && (
            <Section title="Behaviour factors">
              <div className="overflow-x-auto">
                <table className="w-full text-left text-sm">
                  <thead className="text-xs uppercase tracking-wider text-gray-500">
                    <tr>
                      <th className="py-1 pr-4 font-medium">Factor</th>
                      <th className="py-1 pr-4 font-medium">Day mean</th>
                      <th className="py-1 pr-4 font-medium">End of day</th>
                      <th className="py-1 pr-4 font-medium">vs normal</th>
                      <th className="py-1 pr-4 font-medium">vs day before</th>
                      <th className="py-1 font-medium">Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {d.factors
                      .filter((f) => f.status !== 'no_data')
                      .map((f) => (
                        <tr key={f.metric} className="border-t border-gray-100">
                          <td className="py-1.5 pr-4 text-gray-900">{f.label}</td>
                          <td className="py-1.5 pr-4 tabular-nums">{fmt(f.day_mean)}</td>
                          <td className="py-1.5 pr-4 tabular-nums">{fmt(f.end_mean)}</td>
                          <td className="py-1.5 pr-4 tabular-nums">{sigma(f.end_sigmas)}</td>
                          <td className="py-1.5 pr-4 tabular-nums">{pct(f.vs_prev)}</td>
                          <td className="py-1.5">
                            {f.status === 'out_of_band' ? (
                              <span className="rounded px-1.5 py-0.5 text-xs font-medium bg-rose-50 text-rose-700">
                                out of range
                              </span>
                            ) : (
                              <span className="text-xs text-gray-500">in range</span>
                            )}
                          </td>
                        </tr>
                      ))}
                  </tbody>
                </table>
              </div>
            </Section>
          )}

          <Section title="Changes">
            {d.changes.length === 0 ? (
              <p className="text-sm text-gray-500">
                No change to prompt, model, tools or knowledge base, and none in the model or tier
                the provider reports.
              </p>
            ) : (
              <ul className="space-y-2 text-sm">
                {d.changes.map((c, i) => (
                  <li key={i} className="flex flex-wrap items-baseline gap-2">
                    <span
                      className={`rounded px-1.5 py-0.5 text-xs font-medium ${
                        c.marker.origin === 'yours'
                          ? 'bg-violet-50 text-violet-700'
                          : 'bg-amber-50 text-amber-700'
                      }`}
                    >
                      {c.marker.origin === 'yours' ? 'yours' : 'provider'}
                    </span>
                    <span className="font-medium text-gray-900">{c.marker.label}</span>
                    <span className="font-mono text-xs text-gray-600">
                      {c.marker.from} → {c.marker.to}
                    </span>
                    <span className="text-xs text-gray-500">{c.marker.t.slice(11, 16)} UTC</span>
                    <span className="text-gray-700">
                      {c.too_early
                        ? 'too early to tell'
                        : c.moved.length
                          ? c.moved.join(', ')
                          : 'behaviour held steady'}
                    </span>
                    <Link href={`/traces/${c.marker.trace_id}`} className="text-xs text-sky-700 hover:underline">
                      first trace
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </Section>

          <div className="grid gap-4 lg:grid-cols-2">
            <Section title="Alerts">
              {d.alerts.length === 0 ? (
                <p className="text-sm text-gray-500">No detector fired.</p>
              ) : (
                <ul className="space-y-2 text-sm">
                  {d.alerts.map((g) => (
                    <li key={g.detector} className="flex flex-wrap items-baseline gap-2">
                      <span className={`rounded px-1.5 py-0.5 text-xs font-medium ${SEVERITY_CHIP[g.worst] ?? ''}`}>
                        {g.worst}
                      </span>
                      <span className="font-medium text-gray-900">{g.detector}</span>
                      <span className="text-xs text-gray-500">×{g.count}</span>
                      <span className="text-gray-700">{g.latest_headline}</span>
                    </li>
                  ))}
                </ul>
              )}
            </Section>

            <Section title="Flows">
              {d.flows.length === 0 ? (
                <p className="text-sm text-gray-500">No conversations.</p>
              ) : (
                <ul className="flex flex-wrap gap-2 text-sm">
                  {d.flows.map((f) => (
                    <li key={f.flow} className="rounded-md bg-gray-100 px-2 py-1 text-gray-700">
                      {f.label} <span className="font-semibold tabular-nums">{f.count}</span>
                    </li>
                  ))}
                </ul>
              )}
            </Section>
          </div>

          {d.novel.length > 0 && (
            <Section title="Questions the knowledge base missed">
              <ul className="space-y-1 text-sm">
                {d.novel.map((n) => (
                  <li key={n.trace_id}>
                    <Link href={`/traces/${n.trace_id}`} className="text-gray-900 hover:underline">
                      &ldquo;{n.query}&rdquo;
                    </Link>{' '}
                    <span className="text-xs text-gray-500">
                      nearest {n.nearest_doc}, {Math.round(n.score * 100)}%
                    </span>
                  </li>
                ))}
              </ul>
            </Section>
          )}
        </>
      )}
    </div>
  );
}
