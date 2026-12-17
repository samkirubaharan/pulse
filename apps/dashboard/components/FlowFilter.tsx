'use client';

// FlowFilter — the cross-cutting filter above every surface (Observe /
// Alerts / Debug / Verify). Two rows:
//
//   Journey  what the user came to do — the KB document their question
//            landed nearest to ("Registration and passes", "Visa assistance").
//   Health   how the run went — healthy, drift, novel, adversarial, tool-heavy
//            — counted inside the chosen journey.
//
// Writes ?journey=<id>&flow=<flow> on the URL so a filtered link survives.
// Counts come from /api/flows over the same window every screen reads.
import { useEffect, useState } from 'react';
import type { Flow, FlowSummary, FlowsResponse, JourneySummary } from '@/lib/types';
import { useFlow, useJourney } from '@/lib/flowClient';
import { FLOW_DESCRIPTIONS, FLOW_LABELS, FLOW_ORDER } from '@/lib/flows';
import { journeyLabel } from '@/lib/journeys';
import { windowLabel } from '@/lib/rules';

const REFRESH_MS = 10_000;
/** Journeys shown as chips; the rest go in a menu so the row stays one line. */
const MAX_JOURNEY_CHIPS = 6;

const FLOW_TONE: Record<Flow, { active: string; dot: string }> = {
  all: {
    active: 'bg-gray-900 text-white ring-gray-900',
    dot: 'bg-gray-400',
  },
  healthy: {
    active: 'bg-emerald-600 text-white ring-emerald-600',
    dot: 'bg-emerald-500',
  },
  drift: {
    active: 'bg-rose-600 text-white ring-rose-600',
    dot: 'bg-rose-500',
  },
  novel: {
    active: 'bg-violet-600 text-white ring-violet-600',
    dot: 'bg-violet-500',
  },
  adversarial: {
    active: 'bg-red-700 text-white ring-red-700',
    dot: 'bg-red-600',
  },
  'tool-heavy': {
    active: 'bg-amber-600 text-white ring-amber-600',
    dot: 'bg-amber-500',
  },
};

const HEALTH_BAR: Array<[Exclude<Flow, 'all'>, string]> = [
  ['healthy', 'bg-emerald-500'],
  ['drift', 'bg-rose-500'],
  ['novel', 'bg-violet-500'],
  ['adversarial', 'bg-red-600'],
  ['tool-heavy', 'bg-amber-500'],
];

/** A thin stacked bar of the journey's health mix. */
function HealthMix({ j }: { j: JourneySummary }) {
  const total = j.trace_count || 1;
  return (
    <span className="inline-flex h-1.5 w-10 overflow-hidden rounded-full bg-gray-100" aria-hidden>
      {HEALTH_BAR.map(([f, cls]) =>
        j.health[f] > 0 ? (
          <span key={f} className={cls} style={{ width: `${(j.health[f] / total) * 100}%` }} />
        ) : null,
      )}
    </span>
  );
}

function unhealthy(j: JourneySummary): number {
  return j.trace_count - j.health.healthy;
}

export default function FlowFilter() {
  const [flow, setFlow] = useFlow();
  const [journey, setJourney] = useJourney();
  const [data, setData] = useState<FlowsResponse | null>(null);

  useEffect(() => {
    let cancelled = false;
    const qs = journey !== 'all' ? `?journey=${encodeURIComponent(journey)}` : '';
    const tick = async () => {
      try {
        const res = await fetch(`/api/flows${qs}`, { cache: 'no-store' });
        if (!res.ok) return;
        const body = (await res.json()) as FlowsResponse;
        if (!cancelled && body && Array.isArray(body.flows)) setData(body);
      } catch {
        // tolerate; filter still works
      }
    };
    tick();
    const id = setInterval(tick, REFRESH_MS);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [journey]);

  const byFlow: Partial<Record<Flow, FlowSummary>> = {};
  for (const s of data?.flows ?? []) byFlow[s.flow] = s;
  const journeys = data?.journeys ?? [];
  const chips = journeys.slice(0, MAX_JOURNEY_CHIPS);
  const more = journeys.slice(MAX_JOURNEY_CHIPS);
  // Keep the selected journey visible even when it isn't in the top chips.
  const selectedJourney = journeys.find((j) => j.journey === journey);
  const allTraces = journeys.reduce((a, j) => a + j.trace_count, 0);
  const current = byFlow[flow];

  const chipCls = (active: boolean) =>
    [
      'inline-flex items-center gap-2 rounded-full px-3 py-1 text-xs font-medium ring-1 transition',
      active ? 'bg-gray-900 text-white ring-gray-900' : 'bg-white text-gray-700 ring-gray-200 hover:bg-gray-50',
    ].join(' ');
  const countCls = (active: boolean) =>
    [
      'inline-flex min-w-[1.5rem] justify-center rounded-full px-1.5 text-[10px] tabular-nums',
      active ? 'bg-white/20 text-white' : 'bg-gray-100 text-gray-600',
    ].join(' ');

  return (
    <section aria-label="Journey and health filter" className="rounded-xl border border-gray-200 bg-white p-3">
      {/* ---- Journey row ---- */}
      <div className="flex flex-wrap items-center gap-2">
        <div className="mr-2 flex w-16 shrink-0 items-center">
          <span className="text-[11px] font-semibold uppercase tracking-wider text-gray-500">Journey</span>
        </div>
        <button type="button" onClick={() => setJourney('all')} aria-pressed={journey === 'all'} className={chipCls(journey === 'all')}>
          <span>All journeys</span>
          {data && <span className={countCls(journey === 'all')}>{allTraces}</span>}
        </button>
        {chips.map((j) => {
          const active = journey === j.journey;
          const bad = unhealthy(j);
          return (
            <button
              type="button"
              key={j.journey}
              onClick={() => setJourney(j.journey)}
              aria-pressed={active}
              title={`${j.trace_count} traces · ${bad} not healthy · ${j.alert_count} alerts${
                j.mean_judge_score != null ? ` · judge ${j.mean_judge_score}%` : ''
              }`}
              className={chipCls(active)}
            >
              <span>{j.label}</span>
              <HealthMix j={j} />
              <span className={countCls(active)}>{j.trace_count}</span>
            </button>
          );
        })}
        {more.length > 0 && (
          <select
            aria-label="More journeys"
            value={more.some((j) => j.journey === journey) ? journey : ''}
            onChange={(e) => e.target.value && setJourney(e.target.value)}
            className="rounded-full border-0 bg-white px-3 py-1 text-xs text-gray-700 ring-1 ring-gray-200"
          >
            <option value="">{more.length} more…</option>
            {more.map((j) => (
              <option key={j.journey} value={j.journey}>
                {j.label} ({j.trace_count})
              </option>
            ))}
          </select>
        )}
        {journey !== 'all' && !selectedJourney && data && (
          <span className="text-[11px] text-gray-500">
            {journeyLabel(journey)}: no traces in this window
          </span>
        )}
        <span className="ml-auto text-[11px] text-gray-400">
          {data ? windowLabel(data.window_minutes) : ''} · one rule on every screen
        </span>
      </div>

      {/* ---- Health row ---- */}
      <div className="mt-2 flex flex-wrap items-center gap-2 border-t border-gray-100 pt-2">
        <div className="mr-2 flex w-16 shrink-0 items-center">
          <span className="text-[11px] font-semibold uppercase tracking-wider text-gray-500">Health</span>
        </div>
        {FLOW_ORDER.map((f) => {
          const active = flow === f;
          const s = byFlow[f];
          const tone = FLOW_TONE[f];
          return (
            <button
              type="button"
              key={f}
              onClick={() => setFlow(f)}
              aria-pressed={active}
              title={FLOW_DESCRIPTIONS[f]}
              className={[
                'inline-flex items-center gap-2 rounded-full px-3 py-1 text-xs font-medium ring-1 transition',
                active ? tone.active : 'bg-white text-gray-700 ring-gray-200 hover:bg-gray-50',
              ].join(' ')}
            >
              <span
                className={['inline-block h-1.5 w-1.5 rounded-full', active ? 'bg-white/80' : tone.dot].join(' ')}
                aria-hidden
              />
              <span>{f === 'all' ? 'Any health' : FLOW_LABELS[f]}</span>
              {s && (
                <span
                  className={[
                    'inline-flex min-w-[1.5rem] justify-center rounded-full px-1.5 text-[10px] tabular-nums',
                    active ? 'bg-white/20 text-white' : 'bg-gray-100 text-gray-600',
                  ].join(' ')}
                >
                  {s.trace_count}
                </span>
              )}
            </button>
          );
        })}
      </div>

      {current && (current.flow !== 'all' || journey !== 'all') && (
        <div className="mt-2 flex flex-wrap items-center gap-x-5 gap-y-1 border-t border-gray-100 pt-2 text-[11px] text-gray-500">
          {current.flow !== 'all' && (
            <span className="italic text-gray-500">{FLOW_DESCRIPTIONS[current.flow]}</span>
          )}
          <span className="tabular-nums">
            traces: <b className="text-gray-700">{current.trace_count}</b>
          </span>
          {current.mean_judge_score != null && (
            <span className="tabular-nums">
              judge: <b className="text-gray-700">{current.mean_judge_score}%</b>
            </span>
          )}
          {current.mean_grounding != null && (
            <span className="tabular-nums">
              grounding: <b className="text-gray-700">{current.mean_grounding}%</b>
            </span>
          )}
          <span className="tabular-nums">
            alerts: <b className="text-gray-700">{current.alert_count}</b>
          </span>
        </div>
      )}
    </section>
  );
}
