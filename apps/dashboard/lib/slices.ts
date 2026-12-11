// Slicing spans by flow (health) and journey (what the user came to do).
//
// One place for the classification every route used to copy. Each route had
// its own copy that kept only the LAST llm_call of a trace, so a trace whose
// first call blew the output-token band but whose final call was normal
// counted as healthy. Here a trace is judged on its worst call (max output
// tokens, max input tokens, max latency).
import type { Span, Baselines, Flow, FlowSummary, JourneySummary } from './types';
import { aggregatePerCall, aggregatePerTrace, type PerTrace } from './detectors.ts';
import { classifyTrace, isFlow } from './flows.ts';
import { journeyOf, ALL_JOURNEYS, NO_MATCH, NO_RETRIEVAL, isJourneyId } from './journeys.ts';

export type HealthFlow = Exclude<Flow, 'all'>;

export interface TraceSlice {
  trace: PerTrace;
  flow: HealthFlow;
  journey: string;
}

export interface CallPeaks {
  output_tokens?: number;
  input_tokens?: number;
  latency_ms?: number;
}

/** The worst value of each per-call metric, per trace. */
export function peaksByTrace(spans: Span[]): Map<string, CallPeaks> {
  const out = new Map<string, CallPeaks>();
  for (const c of aggregatePerCall(spans)) {
    const p = out.get(c.trace_id);
    if (!p) {
      out.set(c.trace_id, {
        output_tokens: c.output_tokens,
        input_tokens: c.input_tokens,
        latency_ms: c.latency_ms,
      });
    } else {
      p.output_tokens = Math.max(p.output_tokens ?? 0, c.output_tokens);
      p.input_tokens = Math.max(p.input_tokens ?? 0, c.input_tokens);
      p.latency_ms = Math.max(p.latency_ms ?? 0, c.latency_ms);
    }
  }
  return out;
}

export function sliceTraces(spans: Span[], baselines: Baselines): TraceSlice[] {
  const peaks = peaksByTrace(spans);
  return aggregatePerTrace(spans).map((t) => ({
    trace: t,
    flow: classifyTrace(t, peaks.get(t.trace_id) ?? {}, baselines) as HealthFlow,
    journey: journeyOf(t),
  }));
}

export interface SliceFilter {
  flow?: Flow;
  journey?: string | null;
}

export function isFiltered(f: SliceFilter): boolean {
  return (!!f.flow && f.flow !== 'all') || (!!f.journey && f.journey !== ALL_JOURNEYS);
}

export function matches(s: TraceSlice, f: SliceFilter): boolean {
  if (f.flow && f.flow !== 'all' && s.flow !== f.flow) return false;
  if (f.journey && f.journey !== ALL_JOURNEYS && s.journey !== f.journey) return false;
  return true;
}

/** Trace ids that pass the filter. */
export function keepTraceIds(spans: Span[], baselines: Baselines, f: SliceFilter): Set<string> {
  return new Set(sliceTraces(spans, baselines).filter((s) => matches(s, f)).map((s) => s.trace.trace_id));
}

/** The spans of the traces that pass the filter (all spans when unfiltered). */
export function filterSpans(spans: Span[], baselines: Baselines, f: SliceFilter): Span[] {
  if (!isFiltered(f)) return spans;
  const keep = keepTraceIds(spans, baselines, f);
  return spans.filter((s) => keep.has(s.trace_id));
}

/** Read ?flow= and ?journey= from a query string; anything unknown is ignored. */
export function parseSlice(sp: URLSearchParams): { flow: Flow; journey: string } {
  const f = sp.get('flow');
  const j = sp.get('journey');
  return {
    flow: isFlow(f) ? (f as Flow) : 'all',
    journey: isJourneyId(j) ? j : ALL_JOURNEYS,
  };
}

// ---- Summaries for the filter -------------------------------------------------

const HEALTH: HealthFlow[] = ['healthy', 'drift', 'novel', 'adversarial', 'tool-heavy'];

function emptyHealth(): Record<HealthFlow, number> {
  return { healthy: 0, drift: 0, novel: 0, adversarial: 0, 'tool-heavy': 0 };
}

const mean100 = (xs: number[]) =>
  xs.length ? Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 100) : null;

/**
 * Journey and flow summaries for the filter. Flows are counted inside the
 * selected journey, so picking "Registration and passes" shows how healthy
 * registration questions are.
 */
export function summariseSlices(
  slices: TraceSlice[],
  alertTraceIds: Array<string | null | undefined>,
  journey: string = ALL_JOURNEYS,
  labels: { flow: Record<Flow, string>; journey: (id: string) => string },
): { flows: FlowSummary[]; journeys: JourneySummary[] } {
  const alertsByTrace = new Map<string, number>();
  for (const id of alertTraceIds) if (id) alertsByTrace.set(id, (alertsByTrace.get(id) ?? 0) + 1);

  const byJourney = new Map<string, TraceSlice[]>();
  for (const s of slices) {
    const xs = byJourney.get(s.journey) ?? [];
    xs.push(s);
    byJourney.set(s.journey, xs);
  }
  const tail = (id: string) => (id === NO_MATCH ? 1 : id === NO_RETRIEVAL ? 2 : 0);
  const journeys: JourneySummary[] = [...byJourney.entries()]
    .map(([id, xs]) => {
      const health = emptyHealth();
      for (const s of xs) health[s.flow]++;
      return {
        journey: id,
        label: labels.journey(id),
        trace_count: xs.length,
        health,
        mean_judge_score: mean100(xs.map((s) => s.trace.judge_score).filter((x): x is number => x != null)),
        alert_count: xs.reduce((a, s) => a + (alertsByTrace.get(s.trace.trace_id) ?? 0), 0),
      };
    })
    .sort((a, b) => tail(a.journey) - tail(b.journey) || b.trace_count - a.trace_count || a.journey.localeCompare(b.journey));

  const inJourney = journey === ALL_JOURNEYS ? slices : slices.filter((s) => s.journey === journey);
  const flows: FlowSummary[] = (['all', ...HEALTH] as Flow[]).map((flow) => {
    const xs = flow === 'all' ? inJourney : inJourney.filter((s) => s.flow === flow);
    return {
      flow,
      label: labels.flow[flow],
      trace_count: xs.length,
      mean_judge_score: mean100(xs.map((s) => s.trace.judge_score).filter((x): x is number => x != null)),
      mean_grounding: mean100(xs.map((s) => s.trace.nearest_score).filter((x): x is number => x != null)),
      alert_count: xs.reduce((a, s) => a + (alertsByTrace.get(s.trace.trace_id) ?? 0), 0),
    };
  });
  return { flows, journeys };
}
