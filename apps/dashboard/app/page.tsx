'use client';

// Observe surface — the demo showpiece.
//
// Layout (desktop):
//   ┌────────────── Phase indicator ────────────────┐
//   │  Hero traditional strip  (4 emerald metrics)  │ ← stays green
//   │  "What drift looks like" — 5 drift tiles       │ ← pops during drift
//   │  Semantic row — Grounding %  +  Novel-Intent  │
//
// Polls /api/stats every 5s. First paint shows skeletons that match the
// final tile shape so there's no layout jump. Once connected, if the request
// count is still zero we swap to a friendly "Waiting for spans" empty state.
import { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { BarChart } from '@tremor/react';
import BandChart from '@/components/BandChart';
import Sparkline from '@/components/Sparkline';
import Tile, { type TileState } from '@/components/Tile';
import EmptyState from '@/components/EmptyState';
import TileSkeleton from '@/components/TileSkeleton';
import AdvisorPanel from '@/components/AdvisorPanel';
import { applySlice, sliceLabel, useFlow, useJourney } from '@/lib/flowClient';
import { FLOW_LABELS } from '@/lib/flows';
import { windowLabel } from '@/lib/rules';
import type {
  ChangeMarker,
  ReseedEntry,
  StatsResponse,
  TilePoint,
  TileStat,
} from '@/lib/types';

const REFRESH_MS = 5000;
const MIN_SAMPLES_FOR_BAND = 10;

// ---- Helpers ---------------------------------------------------------------

function fmt(n: number | null | undefined, digits = 0): string {
  if (n == null || Number.isNaN(n)) return '—';
  if (!Number.isFinite(n)) return '—';
  return n.toLocaleString(undefined, {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
}

/** Returns the current (last) point's value, or null if the series is empty. */
function current(stat: TileStat | undefined): number | null {
  if (!stat || stat.points.length === 0) return null;
  return stat.points[stat.points.length - 1].value;
}

/** Count out-of-band points in a series, k sigmas wide. */
function breachCount(stat: TileStat | undefined, k = 2): number {
  if (!stat || stat.band.n < MIN_SAMPLES_FOR_BAND) return 0;
  const { mean, stddev } = stat.band;
  const hi = mean + k * stddev;
  const lo = Math.max(0, mean - k * stddev);
  let c = 0;
  for (const p of stat.points) if (p.value > hi || p.value < lo) c++;
  return c;
}

/** Derive a tile's visual state from recent points vs its band. */
function stateOf(
  stat: TileStat | undefined,
  k = 2,
  tailN = 3,
): TileState {
  if (!stat) return 'muted';
  // The server judges each tile with the same rule its detector uses
  // (lib/rules.ts); the local rule below only covers an older server.
  if (stat.state) return stat.state;
  if (stat.band.n < MIN_SAMPLES_FOR_BAND) return 'muted';
  const tail = stat.points.slice(-tailN);
  if (tail.length === 0) return 'ok';
  const { mean, stddev } = stat.band;
  const hi = mean + k * stddev;
  const lo = Math.max(0, mean - k * stddev);
  const out = tail.filter((p) => p.value > hi || p.value < lo).length;
  if (out >= Math.min(2, tail.length)) return 'breach';
  if (out >= 1) return 'warn';
  return 'ok';
}

type Phase = 'awaiting' | 'seeding' | 'healthy' | 'drift' | 'novel' | 'adversarial';

function derivePhase(stats: StatsResponse | null): Phase {
  if (!stats || stats.traffic.request_count === 0) return 'awaiting';
  const ready = stats.output_tokens.band.n >= MIN_SAMPLES_FOR_BAND;
  if (!ready) return 'seeding';
  const drift = [
    stateOf(stats.output_tokens),
    stateOf(stats.tool_call_count),
    stateOf(stats.turn_count),
    stateOf(stats.input_vs_cache),
    stateOf(stats.latency_ms, 3),
  ].filter((s) => s === 'breach' || s === 'warn').length;
  if (drift >= 2) return 'drift';
  if ((stats.novel_intent?.length ?? 0) >= 3) return 'novel';
  return 'healthy';
}

const PHASE_META: Record<Phase, { label: string; dot: string; text: string; bg: string }> = {
  awaiting: {
    label: '— awaiting spans',
    dot: 'bg-gray-400',
    text: 'text-gray-600',
    bg: 'bg-gray-100 ring-gray-200',
  },
  seeding: {
    label: 'Seeding baselines',
    dot: 'bg-sky-500',
    text: 'text-sky-700',
    bg: 'bg-sky-50 ring-sky-200',
  },
  healthy: {
    label: 'Healthy',
    dot: 'bg-emerald-500',
    text: 'text-emerald-700',
    bg: 'bg-emerald-50 ring-emerald-200',
  },
  drift: {
    label: 'Change detected',
    dot: 'bg-rose-500',
    text: 'text-rose-700',
    bg: 'bg-rose-50 ring-rose-200',
  },
  novel: {
    label: 'Novel intents rising',
    dot: 'bg-violet-500',
    text: 'text-violet-700',
    bg: 'bg-violet-50 ring-violet-200',
  },
  adversarial: {
    label: 'Adversarial',
    dot: 'bg-rose-600',
    text: 'text-rose-800',
    bg: 'bg-rose-50 ring-rose-300',
  },
};

// ---- Page ------------------------------------------------------------------

export default function ObservePage() {
  const [stats, setStats] = useState<StatsResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [firstLoad, setFirstLoad] = useState(true);
  const [flow] = useFlow();
  const [journey] = useJourney();

  useEffect(() => {
    let cancelled = false;
    const q = applySlice(new URLSearchParams(), flow, journey).toString();
    const qs = q ? `?${q}` : '';
    const tick = async () => {
      try {
        const res = await fetch(`/api/stats${qs}`, { cache: 'no-store' });
        if (!res.ok) throw new Error(`${res.status}`);
        const body = (await res.json()) as StatsResponse;
        if (!cancelled) {
          setStats(body);
          setError(null);
          setFirstLoad(false);
        }
      } catch (e: any) {
        if (!cancelled) {
          setError(e?.message ?? 'fetch failed');
          setFirstLoad(false);
        }
      }
    };
    tick();
    const id = setInterval(tick, REFRESH_MS);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [flow, journey]);

  const empty = !stats || stats.traffic.request_count === 0;
  const phase = useMemo(() => derivePhase(stats), [stats]);

  return (
    <div className="flex flex-col gap-8">
      {/* ======================= Page header ========================= */}
      <PageHeader
        phase={phase}
        lastUpdated={stats ? new Date() : null}
        flowLabel={sliceLabel(flow !== 'all' ? FLOW_LABELS[flow] : null, journey)}
      />

      {/* ======================= AI Advisor ========================== */}
      <AdvisorPanel />

      {/* ======================= Hero: traditional strip ============= */}
      <HeroStrip stats={stats} firstLoad={firstLoad} />

      {error && (
        <div
          role="status"
          className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-2.5 text-xs text-amber-800"
        >
          <span className="font-semibold">stats fetch error:</span> {error}
        </div>
      )}

      {/* ======================= Drift tiles ========================= */}
      <section aria-labelledby="drift-heading">
        <SectionHeading
          id="drift-heading"
          eyebrow="Below the traditional strip"
          title="What your dashboard misses"
          subtitle="Five σ-banded signals every LLM call emits. When one moves out of band, usually several move together — that's the fingerprint."
        />

        <ChangeStrip changes={stats?.changes ?? []} empty={empty} />

        <div className="mt-5 grid grid-cols-1 gap-5 lg:grid-cols-3">
          {/* 1. Turn count per task */}
          <DriftTile
            title="Turn count"
            subtitle="Per-trace iterations with σ-band"
            factor="factor #1"
            unit="turns/trace"
            stat={stats?.turn_count}
            markers={stats?.changes}
            firstLoad={firstLoad}
            empty={empty}
          />

          {/* 2. Output tokens per call */}
          <DriftTile
            title="Output tokens"
            subtitle="Chattiness detector; cost overlay below"
            factor="factor #2"
            unit="tokens/call"
            stat={stats?.output_tokens}
            markers={stats?.changes}
            firstLoad={firstLoad}
            empty={empty}
            extra={
              stats && stats.output_cost.length > 0 ? (
                <div className="mt-3 rounded-md border border-gray-100 bg-gray-50/80 p-2">
                  <div className="flex items-baseline justify-between">
                    <span className="text-[11px] font-medium uppercase tracking-wide text-gray-500">
                      $ per call
                    </span>
                    <span className="text-xs tabular-nums text-gray-700">
                      $
                      {fmt(
                        stats.output_cost[stats.output_cost.length - 1]
                          ?.value ?? 0,
                        4,
                      )}
                    </span>
                  </div>
                  <Sparkline
                    points={stats.output_cost}
                    color="#10b981"
                    fill="#10b981"
                    height={36}
                  />
                </div>
              ) : null
            }
          />

          {/* 3. Input + cache_read paired tile */}
          <DriftTile
            title="Input + cache_read tokens"
            subtitle="Paired signal — both must move together"
            factor="factor #3 · paired"
            unit="tokens/call"
            stat={stats?.input_vs_cache}
            markers={stats?.changes}
            firstLoad={firstLoad}
            empty={empty}
            paired
            companionLabel="cache_read"
          />

          {/* 4. Latency */}
          <DriftTile
            title="Latency"
            subtitle="Wider σ-band (k=3), fires on 3 slow calls in a row"
            factor="factor #4"
            unit="ms"
            k={3}
            stat={stats?.latency_ms}
            markers={stats?.changes}
            firstLoad={firstLoad}
            empty={empty}
            extraBadge={
              stats && (
                <span
                  className={[
                    'inline-flex items-center rounded-md px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide ring-1',
                    stats.latency_ms.consecutive_breaches >= 3
                      ? 'bg-rose-50 text-rose-700 ring-rose-200'
                      : stats.latency_ms.consecutive_breaches > 0
                      ? 'bg-amber-50 text-amber-700 ring-amber-200'
                      : 'bg-emerald-50 text-emerald-700 ring-emerald-200',
                  ].join(' ')}
                >
                  streak {stats.latency_ms.consecutive_breaches}
                </span>
              )
            }
          />

          {/* 5. Tool calls per task + composition  (spans 2 cols on desktop) */}
          <ToolCallsTile stats={stats} firstLoad={firstLoad} empty={empty} />
        </div>
      </section>

      {/* ======================= Semantic row ======================== */}
      <section aria-labelledby="semantic-heading">
        <SectionHeading
          id="semantic-heading"
          eyebrow="Semantic add-ons"
          title="What customers actually asked"
          subtitle="It's not only your model that changes — the world shifts under you too."
        />
        <div className="mt-5 grid grid-cols-1 gap-5 lg:grid-cols-4">
          <GroundingTile stats={stats} firstLoad={firstLoad} empty={empty} />
          <JudgeScoreTile stats={stats} firstLoad={firstLoad} empty={empty} />
          <NovelIntentTile stats={stats} firstLoad={firstLoad} empty={empty} />
        </div>
      </section>

      <footer className="mt-2 flex items-center justify-between text-xs text-gray-400">
        <span>
          refreshes every 5 s · {stats ? windowLabel(stats.window_minutes) : 'shared window'} of spans
          · a tile turns red when its alert fires
        </span>
        <span className="tabular-nums">
          {stats
            ? `${fmt(stats.traffic.request_count)} traces observed`
            : ''}
        </span>
      </footer>
    </div>
  );
}

// ---- Page header ----------------------------------------------------------

function PageHeader({
  phase,
  lastUpdated,
  flowLabel,
}: {
  phase: Phase;
  lastUpdated: Date | null;
  flowLabel: string | null;
}) {
  const meta = PHASE_META[phase];
  return (
    <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight text-gray-900">
          Observe
          {flowLabel && (
            <span className="ml-3 align-middle text-sm font-normal text-gray-500">
              · <span className="font-medium text-gray-700">{flowLabel}</span> slice
            </span>
          )}
        </h1>
        <p className="mt-1 max-w-2xl text-sm text-gray-500">
          Your dashboard is green. Your LLM is slipping. Your customer already
          knows.
        </p>
      </div>
      <div className="flex items-center gap-3">
        <span
          className={[
            'inline-flex items-center gap-2 rounded-full px-3 py-1 text-xs font-medium ring-1',
            meta.bg,
            meta.text,
          ].join(' ')}
          aria-label={`Phase: ${meta.label}`}
        >
          <span className="relative inline-flex h-2 w-2">
            <span
              className={[
                'absolute inline-flex h-full w-full rounded-full opacity-60',
                meta.dot,
                phase === 'healthy' || phase === 'drift' ? 'animate-pulse-ring' : '',
              ].join(' ')}
              aria-hidden
            />
            <span
              className={['relative inline-flex h-2 w-2 rounded-full', meta.dot].join(' ')}
              aria-hidden
            />
          </span>
          Phase · {meta.label}
        </span>
        {lastUpdated && (
          <span className="hidden text-[11px] tabular-nums text-gray-400 sm:inline">
            updated{' '}
            {lastUpdated.toLocaleTimeString([], {
              hour: '2-digit',
              minute: '2-digit',
              second: '2-digit',
            })}
          </span>
        )}
      </div>
    </div>
  );
}

// ---- Hero top strip --------------------------------------------------------

type StatTone = 'ok' | 'warn' | 'breach' | 'neutral';

function errorTone(pct: number | null): StatTone {
  if (pct == null) return 'neutral';
  if (pct >= 5) return 'breach';
  if (pct >= 1) return 'warn';
  return 'ok';
}

/**
 * The traditional strip, from the spans themselves: requests, LLM-call
 * errors, p95 latency. These can all look fine while the agent drifts, which
 * is the point of the tiles below — but they are real numbers, not a
 * constant "100% uptime" over a drawn flatline. Uptime isn't shown: pulse
 * only sees requests that reached the agent, so a down agent looks quiet.
 */
function HeroStrip({
  stats,
  firstLoad,
}: {
  stats: StatsResponse | null;
  firstLoad: boolean;
}) {
  const t = stats?.traffic;
  const win = stats ? windowLabel(stats.window_minutes) : '';
  const eTone = errorTone(t?.error_rate_pct ?? null);
  const headline =
    !t || t.call_count === 0
      ? 'Traditional metrics'
      : eTone === 'ok'
      ? 'Traditional metrics look fine'
      : 'Traditional metrics: model calls are failing';
  const frame =
    eTone === 'breach'
      ? 'border-rose-200 from-rose-50 via-rose-50/60'
      : eTone === 'warn'
      ? 'border-amber-200 from-amber-50 via-amber-50/60'
      : 'border-emerald-200/70 from-emerald-50 via-emerald-50/70';

  return (
    <section
      aria-label="Traditional dashboard strip"
      className={`relative overflow-hidden rounded-2xl border bg-gradient-to-br to-white p-5 shadow-sm ${frame}`}
    >
      <div className="flex items-center justify-between gap-4">
        <div className="flex items-center gap-2">
          <span
            className={[
              'relative inline-flex h-2.5 w-2.5 rounded-full',
              eTone === 'breach' ? 'bg-rose-500' : eTone === 'warn' ? 'bg-amber-500' : 'bg-emerald-500',
            ].join(' ')}
          />
          <span className="text-xs font-semibold uppercase tracking-wider text-gray-700">
            {headline}
          </span>
        </div>
        <span className="hidden text-[11px] text-gray-500 sm:inline">
          computed from your spans{win ? ` · ${win}` : ''} · these can stay fine while the agent drifts
        </span>
      </div>

      <div className="mt-4 grid grid-cols-2 gap-4 md:grid-cols-4">
        <TopStat
          label="Requests"
          value={t ? fmt(t.request_count) : '—'}
          sub={t ? `${fmt(t.requests_per_hour, 1)} per hour` : undefined}
          sparkline={t && t.request_count > 0 ? t.series : undefined}
          tone="neutral"
          loading={firstLoad}
        />
        <TopStat
          label="Error rate"
          value={t && t.error_rate_pct != null ? `${fmt(t.error_rate_pct, 1)}%` : '—'}
          sub={t ? `${fmt(t.error_count)} of ${fmt(t.call_count)} model calls failed` : undefined}
          tone={eTone}
          loading={firstLoad}
        />
        <TopStat
          label="p95 latency"
          value={t && t.call_count > t.error_count ? `${fmt(t.p95_latency_ms)} ms` : '—'}
          sub="successful model calls"
          tone="neutral"
          loading={firstLoad}
        />
        <TopStat
          label="Model calls"
          value={t ? fmt(t.call_count) : '—'}
          sub={t && t.request_count > 0 ? `${fmt(t.call_count / t.request_count, 1)} per request` : undefined}
          tone="neutral"
          loading={firstLoad}
        />
      </div>
    </section>
  );
}

const TONE_BADGE: Record<StatTone, { text: string; cls: string } | null> = {
  ok: { text: 'OK', cls: 'bg-emerald-100 text-emerald-700 ring-emerald-200' },
  warn: { text: 'Watch', cls: 'bg-amber-100 text-amber-800 ring-amber-200' },
  breach: { text: 'High', cls: 'bg-rose-100 text-rose-700 ring-rose-200' },
  neutral: null,
};

function TopStat({
  label,
  value,
  sub,
  sparkline,
  tone = 'neutral',
  loading,
}: {
  label: string;
  value: string;
  sub?: string;
  sparkline?: TilePoint[];
  tone?: StatTone;
  loading?: boolean;
}) {
  const badge = TONE_BADGE[tone];
  return (
    <div className="rounded-xl border border-gray-100 bg-white/70 p-4 backdrop-blur-sm transition-all duration-150 hover:bg-white">
      <div className="flex items-start justify-between">
        <div className="min-w-0">
          <div className="text-[11px] font-medium uppercase tracking-wider text-gray-500">
            {label}
          </div>
          <div className="mt-1 text-2xl font-semibold tabular-nums text-gray-900">
            {loading ? (
              <span className="shimmer inline-block h-7 w-20 rounded align-middle" />
            ) : (
              value
            )}
          </div>
          {sub && (
            <div className="mt-0.5 text-[11px] text-gray-500">{sub}</div>
          )}
        </div>
        {badge && (
          <span
            className={`inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide ring-1 ${badge.cls}`}
          >
            {badge.text}
          </span>
        )}
      </div>
      {sparkline && (
        <div className="mt-2 h-8">
          <Sparkline points={sparkline} color="#6b7280" fill="#9ca3af" height={32} />
        </div>
      )}
    </div>
  );
}

// ---- Section heading ------------------------------------------------------

function SectionHeading({
  id,
  eyebrow,
  title,
  subtitle,
}: {
  id?: string;
  eyebrow?: string;
  title: string;
  subtitle?: string;
}) {
  return (
    <div className="flex flex-col gap-1">
      {eyebrow && (
        <span className="text-[11px] font-semibold uppercase tracking-wider text-sky-600">
          {eyebrow}
        </span>
      )}
      <h2 id={id} className="text-lg font-semibold tracking-tight text-gray-900">
        {title}
      </h2>
      {subtitle && (
        <p className="max-w-2xl text-sm text-gray-500">{subtitle}</p>
      )}
    </div>
  );
}

// ---- Generic drift tile wrapper ------------------------------------------

// ---- Change strip ----------------------------------------------------------
// Lists the config changes in the window, newest first, so a band breach can
// be read against them: violet is a change you made (prompt, model, tools,
// KB); amber is the provider reporting a different model or service tier.
// The same changes are drawn as dashed lines on every drift tile. With drift
// and no line at all, nothing changed on either side — that is silent drift.

const ORIGIN_CHIP: Record<ChangeMarker['origin'], string> = {
  yours: 'bg-violet-50 text-violet-700 ring-violet-200',
  provider: 'bg-amber-50 text-amber-700 ring-amber-200',
};

function useReseedHistory(): [ReseedEntry[], () => Promise<void>] {
  const [history, setHistory] = useState<ReseedEntry[]>([]);
  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/baselines/reseed', { cache: 'no-store' });
      if (res.ok) setHistory((await res.json()) as ReseedEntry[]);
    } catch {
      // history is a nice-to-have; the strip still works without it
    }
  }, []);
  useEffect(() => {
    load();
  }, [load]);
  return [history, load];
}

function fmtWhen(iso: string): string {
  return new Date(iso).toLocaleString([], {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

/**
 * "Reseed after this change" — only on your own changes. After a change you
 * meant to make, the old bands describe the old agent and every tile stays
 * red; this resets the bands from the calls after the change and records
 * when and why. Provider changes get no button: those are what pulse is
 * there to catch.
 */
function ReseedStep({
  marker,
  done,
  onDone,
}: {
  marker: ChangeMarker;
  done: ReseedEntry | undefined;
  onDone: () => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  if (done) {
    return (
      <span className="text-[11px] text-emerald-700" title={done.reason}>
        bands reseeded {fmtWhen(done.at)}
      </span>
    );
  }
  const run = async () => {
    const reason = window.prompt(
      `Reset the normal ranges from the calls after this change?\n\n` +
        `${marker.label}: ${marker.from} → ${marker.to}\n\n` +
        `Only do this if you meant to make the change. The old bands are replaced, ` +
        `and pulse keeps a record of when and why. Why are you reseeding?`,
      `${marker.label} changed on purpose: ${marker.from} → ${marker.to}`,
    );
    if (reason == null || !reason.trim()) return;
    setBusy(true);
    setMsg(null);
    try {
      const res = await fetch('/api/baselines/reseed', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          since: marker.t,
          reason: reason.trim(),
          marker: { field: marker.field, from: marker.from, to: marker.to },
        }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) setMsg(body?.error ?? `reseed failed (${res.status})`);
      else await onDone();
    } catch (e) {
      setMsg(e instanceof Error ? e.message : 'reseed failed');
    } finally {
      setBusy(false);
    }
  };
  return (
    <span className="inline-flex items-center gap-2">
      <button
        type="button"
        onClick={run}
        disabled={busy}
        className="rounded-md px-2 py-0.5 text-[11px] font-medium text-violet-700 ring-1 ring-violet-200 hover:bg-violet-50 disabled:opacity-50"
        title="Reset the normal ranges from the calls after this change, and record why"
      >
        {busy ? 'reseeding…' : 'Reseed after this change'}
      </button>
      {msg && <span className="text-[11px] text-amber-700">{msg}</span>}
    </span>
  );
}

function ChangeStrip({
  changes,
  empty,
}: {
  changes: ChangeMarker[];
  empty: boolean;
}) {
  const [history, reloadHistory] = useReseedHistory();
  if (empty) return null;
  const recent = [...changes].reverse().slice(0, 5);
  const latestYours = recent.find((c) => c.origin === 'yours');
  const last = history[0];
  return (
    <div className="mt-4 rounded-lg border border-gray-200 bg-white px-4 py-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <span className="text-[11px] font-medium uppercase tracking-wider text-gray-500">
          Changes in this window
        </span>
        <span className="text-[11px] text-gray-400">
          <span className="text-violet-600">┆ your change</span>
          {' · '}
          <span className="text-amber-600">┆ provider change</span>
        </span>
      </div>
      {recent.length === 0 ? (
        <p className="mt-1.5 text-xs text-gray-500">
          Pulse saw no change to prompt, model, tools or knowledge base, or to
          the model and tier the provider reports. A band breach below with no
          change marked is silent drift.
        </p>
      ) : (
        <ul className="mt-2 flex flex-col gap-1.5">
          {recent.map((c) => (
            <li
              key={`${c.t}-${c.field}`}
              className="flex flex-wrap items-center gap-2 text-xs text-gray-700"
            >
              <span
                className={[
                  'inline-flex items-center rounded-md px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide ring-1',
                  ORIGIN_CHIP[c.origin],
                ].join(' ')}
              >
                {c.origin === 'yours' ? 'yours' : 'provider'}
              </span>
              <span className="font-medium">{c.label}</span>
              <span className="tabular-nums text-gray-500">
                {c.from} → {c.to}
              </span>
              <span className="tabular-nums text-gray-400">
                {new Date(c.t).toLocaleTimeString([], {
                  hour: '2-digit',
                  minute: '2-digit',
                  second: '2-digit',
                })}
              </span>
              <Link
                href={`/traces/${encodeURIComponent(c.trace_id)}`}
                className="text-sky-700 hover:underline"
              >
                first trace
              </Link>
              {c.origin === 'yours' && (c === latestYours || history.some((h) => h.since === c.t)) && (
                <ReseedStep
                  marker={c}
                  done={history.find((h) => h.since === c.t)}
                  onDone={reloadHistory}
                />
              )}
            </li>
          ))}
        </ul>
      )}
      {last && (
        <p className="mt-2 border-t border-gray-100 pt-2 text-[11px] text-gray-500">
          Bands last reseeded {fmtWhen(last.at)} from calls after {fmtWhen(last.since)}:{' '}
          <span className="text-gray-700">{last.reason}</span>
          {last.kept.length > 0 && (
            <span className="text-gray-400"> · kept old band for {last.kept.join(', ')} (too few samples)</span>
          )}
        </p>
      )}
    </div>
  );
}

function DriftTile({
  title,
  subtitle,
  factor,
  unit,
  stat,
  firstLoad,
  empty,
  k = 2,
  paired = false,
  companionLabel,
  extra,
  extraBadge,
  className,
  markers,
}: {
  title: string;
  subtitle?: string;
  factor: string;
  unit: string;
  stat: TileStat | undefined;
  firstLoad: boolean;
  empty: boolean;
  k?: number;
  paired?: boolean;
  companionLabel?: string;
  extra?: React.ReactNode;
  extraBadge?: React.ReactNode;
  className?: string;
  markers?: ChangeMarker[];
}) {
  const state = stateOf(stat, k);
  const breaches = breachCount(stat, k);
  const cur = current(stat);

  return (
    <Tile
      title={title}
      subtitle={subtitle}
      state={empty ? 'muted' : state}
      className={className}
      badge={
        <>
          {extraBadge}
          <span className="inline-flex items-center rounded-md bg-sky-50 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-sky-700 ring-1 ring-sky-200">
            {factor}
          </span>
        </>
      }
      footer={
        stat && stat.band.n >= MIN_SAMPLES_FOR_BAND ? (
          <div className="flex flex-wrap gap-x-5 gap-y-1 tabular-nums">
            <FooterStat label="mean" value={fmt(stat.band.mean, 1)} />
            <FooterStat label="σ" value={fmt(stat.band.stddev, 2)} />
            <FooterStat
              label="out of band in window"
              value={fmt(breaches)}
              tone={breaches > 0 ? 'warn' : undefined}
            />
            <FooterStat label="n" value={fmt(stat.band.n)} />
          </div>
        ) : stat && stat.band.n > 0 ? (
          <span className="text-[11px] text-gray-500">
            seeding baseline — {stat.band.n}/{MIN_SAMPLES_FOR_BAND} samples
          </span>
        ) : null
      }
      srDescription={
        cur != null
          ? `${title} current value ${fmt(cur, 1)} ${unit}, ${breaches} breaches of ±${k}σ band.`
          : `${title} has no data yet.`
      }
    >
      {firstLoad ? (
        <TileSkeleton height={200} />
      ) : empty ? (
        <EmptyState height={200} />
      ) : (
        <>
          <CurrentValue value={cur} unit={unit} state={state} />
          {stat?.state_reason && (
            <p className="-mt-1 mb-1 text-[11px] text-gray-500">{stat.state_reason}</p>
          )}
          <BandChart
            points={stat!.points}
            band={stat!.band}
            k={k}
            breach={state === 'breach'}
            primaryLabel={title.toLowerCase()}
            companionBand={paired ? stat!.companion_band : undefined}
            companionLabel={companionLabel}
            height={160}
            markers={markers}
          />
          {extra}
        </>
      )}
    </Tile>
  );
}

function CurrentValue({
  value,
  unit,
  state,
}: {
  value: number | null;
  unit: string;
  state: TileState;
}) {
  const valueColor =
    state === 'breach'
      ? 'text-rose-700'
      : state === 'warn'
      ? 'text-amber-700'
      : 'text-gray-900';
  return (
    <div className="mb-2 flex items-baseline gap-2">
      <span
        className={['text-3xl font-semibold tabular-nums leading-none', valueColor].join(
          ' ',
        )}
      >
        {fmt(value, 0)}
      </span>
      <span className="text-xs text-gray-500">{unit}</span>
    </div>
  );
}

function FooterStat({
  label,
  value,
  tone,
}: {
  label: string;
  value: string;
  tone?: 'warn';
}) {
  return (
    <span className="inline-flex items-baseline gap-1 text-[11px]">
      <span className="font-medium uppercase tracking-wide text-gray-400">
        {label}
      </span>
      <span
        className={[
          'text-xs',
          tone === 'warn' ? 'font-semibold text-amber-700' : 'text-gray-700',
        ].join(' ')}
      >
        {value}
      </span>
    </span>
  );
}

// ---- Tool calls tile (count + composition) -------------------------------

function ToolCallsTile({
  stats,
  firstLoad,
  empty,
}: {
  stats: StatsResponse | null;
  firstLoad: boolean;
  empty: boolean;
}) {
  const stat = stats?.tool_call_count;
  const countState = stateOf(stat);
  const mix = stats?.tool_mix;
  // The tile shows both halves of factor #5: the count band and the tool mix
  // (the behavioural-shift alert). It is as red as the worse of the two.
  const RANK: Record<TileState, number> = { muted: 0, ok: 1, warn: 2, breach: 3 };
  const state: TileState =
    mix && RANK[mix.state as TileState] > RANK[countState] ? (mix.state as TileState) : countState;
  const breaches = breachCount(stat);
  const cur = current(stat);
  const comp = stats?.tool_composition ?? [];

  return (
    <Tile
      title="Tool calls per task"
      subtitle="σ-band on count (left) + composition over tool.name (right)"
      state={empty ? 'muted' : state}
      className="lg:col-span-2"
      badge={
        <span className="inline-flex items-center rounded-md bg-sky-50 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-sky-700 ring-1 ring-sky-200">
          factor #5
        </span>
      }
      footer={
        stat && stat.band.n >= MIN_SAMPLES_FOR_BAND ? (
          <div className="flex flex-wrap gap-x-5 gap-y-1 tabular-nums">
            <FooterStat label="mean" value={fmt(stat.band.mean, 1)} />
            <FooterStat label="σ" value={fmt(stat.band.stddev, 2)} />
            <FooterStat
              label="out of band in window"
              value={fmt(breaches)}
              tone={breaches > 0 ? 'warn' : undefined}
            />
            <FooterStat
              label="distinct tools"
              value={fmt(comp.length)}
            />
          </div>
        ) : null
      }
      srDescription={
        cur != null
          ? `Tool calls per task, current ${fmt(cur, 1)}, ${breaches} breaches, ${comp.length} distinct tools in use.`
          : 'Tool calls per task, no data yet.'
      }
    >
      {firstLoad ? (
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
          <TileSkeleton height={200} showFooter={false} />
          <TileSkeleton height={200} showFooter={false} />
        </div>
      ) : empty ? (
        <EmptyState height={200} />
      ) : (
        <div className="grid grid-cols-1 gap-5 md:grid-cols-2">
          <div>
            <CurrentValue value={cur} unit="tool calls/trace" state={state} />
            <BandChart
              points={stat!.points}
              band={stat!.band}
              k={2}
              breach={state === 'breach'}
              primaryLabel="tool calls"
              height={160}
              markers={stats?.changes}
            />
          </div>
          <div>
            <div className="mb-2 flex items-baseline justify-between gap-2">
              <span className="text-[11px] font-medium uppercase tracking-wider text-gray-500">
                Composition
              </span>
              {mix && mix.jsd != null && (
                <span
                  className={[
                    'text-[11px] tabular-nums',
                    mix.state === 'breach' ? 'text-rose-700' : mix.state === 'warn' ? 'text-amber-700' : 'text-gray-500',
                  ].join(' ')}
                  title="Jensen–Shannon divergence of the last 20 tool calls from the tool mix in the baseline. 0.10 fires the Behavioural Shift alert."
                >
                  {mix.against === 'baseline' ? 'vs baseline' : 'vs first half (no baseline mix yet)'} · JSD{' '}
                  {fmt(mix.jsd, 2)}
                  {mix.worst && mix.state !== 'ok'
                    ? ` · ${mix.worst} ${Math.round((mix.was ?? 0) * 100)}% → ${Math.round((mix.now ?? 0) * 100)}%`
                    : ''}
                </span>
              )}
            </div>
            {comp.length === 0 ? (
              <EmptyState
                title="No tool invocations yet"
                subtitle="Composition appears once the agent uses a tool."
                command=""
                height={160}
              />
            ) : (
              <BarChart
                data={comp}
                index="name"
                categories={['count']}
                colors={['sky']}
                showLegend={false}
                yAxisWidth={30}
                className="h-44"
              />
            )}
          </div>
        </div>
      )}
    </Tile>
  );
}

// ---- Grounding % tile -----------------------------------------------------

function GroundingTile({
  stats,
  firstLoad,
  empty,
}: {
  stats: StatsResponse | null;
  firstLoad: boolean;
  empty: boolean;
}) {
  const g = stats?.grounding_pct;
  const pct = g?.current ?? 0;
  const state: TileState = empty
    ? 'muted'
    : pct >= 65
    ? 'ok'
    : pct >= 45
    ? 'warn'
    : 'breach';
  const valueColor =
    state === 'breach'
      ? 'text-rose-700'
      : state === 'warn'
      ? 'text-amber-700'
      : state === 'ok'
      ? 'text-emerald-700'
      : 'text-gray-900';
  return (
    <Tile
      title="Grounding %"
      subtitle="Derived from retrieval top-hit similarity"
      state={state}
      badge={
        <span className="inline-flex items-center rounded-md bg-violet-50 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-violet-700 ring-1 ring-violet-200">
          semantic
        </span>
      }
      srDescription={`Grounding ${pct} percent.`}
    >
      {firstLoad ? (
        <TileSkeleton height={160} showFooter={false} />
      ) : empty || !g ? (
        <EmptyState height={160} />
      ) : (
        <div>
          <div className="flex items-baseline gap-2">
            <span
              className={[
                'text-4xl font-semibold tabular-nums leading-none',
                valueColor,
              ].join(' ')}
            >
              {pct}
            </span>
            <span className="text-sm text-gray-500">%</span>
          </div>
          <div className="mt-3 h-20">
            <Sparkline
              points={g.series}
              color={
                state === 'breach'
                  ? '#e11d48'
                  : state === 'warn'
                  ? '#d97706'
                  : '#7c3aed'
              }
              fill={
                state === 'breach'
                  ? '#e11d48'
                  : state === 'warn'
                  ? '#d97706'
                  : '#7c3aed'
              }
              height={80}
            />
          </div>
          <div className="mt-2 text-[11px] text-gray-500">
            floor 45% · healthy ≥ 65%
          </div>
        </div>
      )}
    </Tile>
  );
}

// ---- Novel-Intent inbox ---------------------------------------------------

function NovelIntentTile({
  stats,
  firstLoad,
  empty,
}: {
  stats: StatsResponse | null;
  firstLoad: boolean;
  empty: boolean;
}) {
  const items = stats?.novel_intent ?? [];
  const state: TileState = empty ? 'muted' : items.length >= 3 ? 'warn' : 'ok';
  return (
    <Tile
      title="Novel-Intent inbox"
      subtitle="Queries whose top retrieval score fell below the grounding floor (0.45), grouped by nearest knowledge-base doc — newest first."
      state={state}
      className="lg:col-span-2"
      badge={
        <>
          {items.length > 0 && (
            <span className="inline-flex items-center rounded-full bg-amber-50 px-2 py-0.5 text-[10px] font-semibold tabular-nums text-amber-700 ring-1 ring-amber-200">
              {items.length} new
            </span>
          )}
          <span className="inline-flex items-center rounded-md bg-violet-50 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-violet-700 ring-1 ring-violet-200">
            semantic
          </span>
        </>
      }
      srDescription={`${items.length} novel-intent queries in inbox.`}
    >
      {firstLoad ? (
        <TileSkeleton height={220} />
      ) : empty ? (
        <EmptyState height={220} />
      ) : items.length === 0 ? (
        <div className="flex h-44 flex-col items-center justify-center rounded-lg bg-gray-50/60 text-center">
          <div className="text-sm font-medium text-gray-700">
            Inbox clear
          </div>
          <div className="mt-1 text-xs text-gray-500">
            Every recent query grounded above the 0.45 floor.
          </div>
        </div>
      ) : (
        <ul className="max-h-72 divide-y divide-gray-100 overflow-auto rounded-md border border-gray-100">
          {items.map((q, i) => {
            const promoteHref = `/verify?${new URLSearchParams({
              from: 'novel_intent',
              source: 'novel_intent',
              title: `KB gap: ${q.nearest_doc}`,
              user_query: q.query,
              expected: `Agent should either (a) ground this answer in a new KB entry, or (b) gracefully defer. Top retrieval similarity ${q.score.toFixed(2)} is below the 0.45 floor.`,
              source_ref: `novel_intent:${q.nearest_doc}`,
            }).toString()}`;
            return (
              <li
                key={i}
                className="flex items-start justify-between gap-3 px-3 py-2.5 transition-colors hover:bg-gray-50"
              >
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm text-gray-900">{q.query}</p>
                  <p className="mt-0.5 text-[11px] text-gray-500">
                    nearest:{' '}
                    <span className="font-mono text-gray-600">
                      {q.nearest_doc}
                    </span>
                  </p>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  <Link
                    href={promoteHref}
                    className="rounded-md border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[10px] font-semibold text-emerald-700 hover:bg-emerald-100"
                  >
                    → eval
                  </Link>
                  <span className="inline-flex items-center rounded-md bg-amber-50 px-2 py-0.5 text-[10px] font-semibold tabular-nums text-amber-700 ring-1 ring-amber-200">
                    sim {q.score.toFixed(2)}
                  </span>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </Tile>
  );
}

// ---- Judge score % tile (generation-side grounding) ----------------------

function JudgeScoreTile({
  stats,
  firstLoad,
  empty,
}: {
  stats: StatsResponse | null;
  firstLoad: boolean;
  empty: boolean;
}) {
  const j = stats?.judge_score_pct;
  const pct = j?.current ?? 0;
  const hasBand = !!j && j.band.n >= MIN_SAMPLES_FOR_BAND;
  const state: TileState = empty
    ? 'muted'
    : !hasBand || !j
    ? 'muted'
    : j.state
    ? j.state
    : pct >= j.band.mean - 2 * j.band.stddev
    ? 'ok'
    : pct >= j.band.mean - 3 * j.band.stddev
    ? 'warn'
    : 'breach';
  const valueColor =
    state === 'breach'
      ? 'text-rose-700'
      : state === 'warn'
      ? 'text-amber-700'
      : state === 'ok'
      ? 'text-emerald-700'
      : 'text-gray-900';
  return (
    <Tile
      title="Judge score %"
      subtitle="Sonnet 4.6 scores answer ↔ context fidelity (generation-side)"
      state={state}
      badge={
        <span className="inline-flex items-center rounded-md bg-violet-50 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-violet-700 ring-1 ring-violet-200">
          semantic
        </span>
      }
      footer={
        hasBand && j ? (
          <div className="flex flex-wrap gap-x-5 gap-y-1 tabular-nums">
            <FooterStat label="mean" value={fmt(j.band.mean, 1)} />
            <FooterStat label="σ" value={fmt(j.band.stddev, 2)} />
            <FooterStat label="n" value={fmt(j.band.n)} />
          </div>
        ) : j && j.band.n > 0 ? (
          <span className="text-[11px] text-gray-500">
            seeding baseline — {j.band.n}/{MIN_SAMPLES_FOR_BAND} samples
          </span>
        ) : null
      }
      srDescription={`Judge score ${pct} percent.`}
    >
      {firstLoad ? (
        <TileSkeleton height={160} showFooter={false} />
      ) : empty || !j ? (
        <EmptyState height={160} />
      ) : (
        <div>
          <div className="flex items-baseline gap-2">
            <span
              className={[
                'text-4xl font-semibold tabular-nums leading-none',
                valueColor,
              ].join(' ')}
            >
              {pct}
            </span>
            <span className="text-sm text-gray-500">%</span>
          </div>
          <div className="mt-3 h-20">
            <Sparkline
              points={j.points}
              color={
                state === 'breach'
                  ? '#e11d48'
                  : state === 'warn'
                  ? '#d97706'
                  : '#7c3aed'
              }
              fill={
                state === 'breach'
                  ? '#e11d48'
                  : state === 'warn'
                  ? '#d97706'
                  : '#7c3aed'
              }
              height={80}
            />
          </div>
          <div className="mt-2 text-[11px] text-gray-500">
            answer ↔ context fidelity
          </div>
        </div>
      )}
    </Tile>
  );
}
