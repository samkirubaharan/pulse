// Daily digest — the day's agent behaviour, written out in plain words.
//
// The dashboard answers "what is the agent doing right now?" for whoever has
// it open. The digest answers the same question for someone who wasn't
// watching: once a day it reads the last 24 hours of spans and writes down
//
//   1. a verdict — steady, your change moved things, the provider changed
//      something, or silent drift (behaviour moved with nothing changed)
//   2. what changed, from the change markers, and what each change moved
//   3. where each drift factor ended the day against its normal range, and
//      against the day before
//   4. which detectors fired, how the traffic split across flows, and the
//      questions the knowledge base couldn't answer
//   5. a short "look at" list, in order
//
// It's rule-based like the advisor: no model call, no API key, the same
// σ-bands the tiles use. The reseed rule from the drift write-up holds here
// too: reseed the baselines only after a change you meant, never to quiet
// silent drift.
//
// Pure functions over spans, alerts and baselines. Value imports carry the
// .ts extension so the tests run on Node's type stripping with nothing to
// install.
import {
  detectChangeMarkers,
  compareAroundMarker,
  hasMoved,
  describeShift,
  hasConfigFingerprint,
  factorSeries,
  FACTOR_LABELS,
  CHANGE_WINDOW,
  type FactorMetric,
} from './changes.ts';
import { aggregatePerCall, aggregatePerTrace } from './detectors.ts';
import { classifyTrace, FLOW_LABELS } from './flows.ts';
import type {
  Alert,
  Baselines,
  ChangeMarker,
  Flow,
  Severity,
  Span,
} from './types';

const K = 2;
const K_LATENCY = 3;
const MIN_SAMPLES_FOR_BAND = 10;
const MOVED_FRACTION = 0.2;
const NOVEL_FLOOR = 0.45;
const MAX_NOVEL = 5;

export type DigestVerdict =
  | 'quiet'
  | 'steady'
  | 'watch'
  | 'your_change'
  | 'provider_change'
  | 'silent_drift';

export type FactorStatus = 'no_data' | 'steady' | 'out_of_band';

export interface DigestFactor {
  metric: FactorMetric;
  label: string;
  n: number;
  day_mean: number | null;
  /** Mean of the last CHANGE_WINDOW samples: where the factor ended the day. */
  end_mean: number | null;
  /** end_mean against the baseline band, in σ. Null without a band. */
  end_sigmas: number | null;
  /** day_mean against the previous day's mean, as a fraction. */
  vs_prev: number | null;
  status: FactorStatus;
}

export interface DigestChange {
  marker: ChangeMarker;
  moved: string[]; // e.g. "turns +1.2 (+4.0σ)"
  too_early: boolean; // fewer than MIN_SIDE samples after it
}

export interface DigestAlertGroup {
  detector: string;
  count: number;
  worst: Severity;
  latest_headline: string;
  trace_id: string | null;
}

export interface Digest {
  day: string; // YYYY-MM-DD of the window's end, UTC
  from: string;
  to: string;
  verdict: DigestVerdict;
  headline: string;
  summary: string[];
  traffic: { traces: number; calls: number; prev_traces: number | null };
  changes: DigestChange[];
  factors: DigestFactor[];
  alerts: DigestAlertGroup[];
  flows: { flow: Flow; label: string; count: number }[];
  novel: { query: string; nearest_doc: string; score: number; trace_id: string }[];
  look_at: string[];
  fingerprinted: boolean;
  markdown: string;
}

export interface DigestInput {
  spans: Span[]; // the digest's window
  /** The window before it: day-on-day comparison, and the "before" side of
   *  a change made in the day's first minutes. */
  prevSpans?: Span[];
  baselines: Baselines;
  alerts?: Alert[]; // alerts created in the window
  from: string;
  to: string;
}

// ---- small helpers -----------------------------------------------------------

const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;

function fmt(x: number): string {
  const d = Math.abs(x) >= 100 ? 0 : Math.abs(x) >= 10 ? 1 : 2;
  return String(Number(x.toFixed(d)));
}

function pct(f: number): string {
  const p = Math.round(f * 100);
  return `${p > 0 ? '+' : ''}${p}%`;
}

function hhmm(iso: string): string {
  return iso.slice(11, 16) + ' UTC';
}

function joinWords(xs: string[]): string {
  if (xs.length <= 1) return xs.join('');
  if (xs.length === 2) return `${xs[0]} and ${xs[1]}`;
  return `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`;
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

const SEVERITY_RANK: Record<Severity, number> = { info: 0, warn: 1, critical: 2 };

// ---- sections ------------------------------------------------------------------

export function digestFactors(
  spans: Span[],
  prevSpans: Span[],
  baselines: Baselines,
): DigestFactor[] {
  const today = factorSeries(spans);
  const prev = factorSeries(prevSpans);
  return (Object.keys(today) as FactorMetric[]).map((metric) => {
    const xs = today[metric].map((s) => s.value);
    const px = prev[metric].map((s) => s.value);
    const label = FACTOR_LABELS[metric];
    if (xs.length === 0) {
      return {
        metric,
        label,
        n: 0,
        day_mean: null,
        end_mean: null,
        end_sigmas: null,
        vs_prev: null,
        status: 'no_data' as const,
      };
    }
    const dayMean = mean(xs);
    const endMean = mean(xs.slice(-CHANGE_WINDOW));
    const band = baselines[metric];
    const hasBand = band && band.n >= MIN_SAMPLES_FOR_BAND && band.stddev > 0;
    const endSigmas = hasBand ? (endMean - band.mean) / band.stddev : null;
    const k = metric === 'latency_ms' ? K_LATENCY : K;
    const enough = xs.length >= CHANGE_WINDOW;
    const prevMean = px.length ? mean(px) : null;
    return {
      metric,
      label,
      n: xs.length,
      day_mean: dayMean,
      end_mean: endMean,
      end_sigmas: endSigmas,
      vs_prev:
        prevMean == null || prevMean === 0 ? null : (dayMean - prevMean) / Math.abs(prevMean),
      status:
        enough && endSigmas != null && Math.abs(endSigmas) > k
          ? ('out_of_band' as const)
          : ('steady' as const),
    };
  });
}

export function digestChanges(
  spans: Span[],
  prevSpans: Span[],
  baselines: Baselines,
  from: string,
): DigestChange[] {
  // Detect over yesterday + today so the first call of the day is compared
  // with the last call of yesterday, then keep the markers inside the window.
  const all = [...prevSpans, ...spans];
  const markers = detectChangeMarkers(all).filter((m) => m.t >= from);
  return markers.map((m, i) => {
    const next = markers.slice(i + 1).find((x) => x.origin === m.origin);
    const shifts = compareAroundMarker(all, m, baselines, { until: next?.t ?? null });
    return {
      marker: m,
      moved: shifts.filter(hasMoved).map(describeShift),
      too_early: shifts.length === 0,
    };
  });
}

export function digestAlerts(alerts: Alert[]): DigestAlertGroup[] {
  const groups = new Map<string, DigestAlertGroup & { latest_t: string }>();
  for (const a of alerts) {
    const t = a.created_at ?? '';
    const g = groups.get(a.detector);
    if (!g) {
      groups.set(a.detector, {
        detector: a.detector,
        count: 1,
        worst: a.severity,
        latest_headline: a.headline,
        trace_id: a.trace_id ?? null,
        latest_t: t,
      });
      continue;
    }
    g.count += 1;
    if (SEVERITY_RANK[a.severity] > SEVERITY_RANK[g.worst]) g.worst = a.severity;
    if (t >= g.latest_t) {
      g.latest_t = t;
      g.latest_headline = a.headline;
      g.trace_id = a.trace_id ?? null;
    }
  }
  return [...groups.values()]
    .sort(
      (a, b) =>
        SEVERITY_RANK[b.worst] - SEVERITY_RANK[a.worst] || b.count - a.count,
    )
    .map(({ latest_t: _t, ...g }) => g);
}

export function digestFlows(
  spans: Span[],
  baselines: Baselines,
): { flow: Flow; label: string; count: number }[] {
  const calls = aggregatePerCall(spans);
  const byTrace = new Map<string, { output_tokens: number; input_tokens: number; latency_ms: number }>();
  for (const c of calls) {
    // Use the trace's largest call: a trace drifts if any of its calls do.
    const cur = byTrace.get(c.trace_id);
    byTrace.set(c.trace_id, {
      output_tokens: Math.max(cur?.output_tokens ?? 0, c.output_tokens),
      input_tokens: Math.max(cur?.input_tokens ?? 0, c.input_tokens),
      latency_ms: Math.max(cur?.latency_ms ?? 0, c.latency_ms),
    });
  }
  const counts = new Map<Flow, number>();
  for (const t of aggregatePerTrace(spans)) {
    const f = classifyTrace(t, byTrace.get(t.trace_id) ?? {}, baselines);
    counts.set(f, (counts.get(f) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([flow, count]) => ({ flow, label: FLOW_LABELS[flow], count }))
    .sort((a, b) => b.count - a.count);
}

export function digestNovel(spans: Span[]): Digest['novel'] {
  return aggregatePerTrace(spans)
    .filter((t) => t.user_query && t.nearest_score != null && t.nearest_score < NOVEL_FLOOR)
    .sort((a, b) => (a.nearest_score ?? 0) - (b.nearest_score ?? 0))
    .slice(0, MAX_NOVEL)
    .map((t) => ({
      query: t.user_query!,
      nearest_doc: t.nearest_doc ?? 'unknown',
      score: t.nearest_score ?? 0,
      trace_id: t.trace_id,
    }));
}

// ---- verdict and words -------------------------------------------------------

function factorPhrase(f: DigestFactor): string {
  const dir = (f.end_sigmas ?? 0) > 0 ? 'above' : 'below';
  return `${f.label} ${dir} its normal range (${fmt(f.end_mean ?? 0)}, ${
    (f.end_sigmas ?? 0) > 0 ? '+' : ''
  }${fmt(f.end_sigmas ?? 0)}σ)`;
}

export function buildDigest(input: DigestInput): Digest {
  const { spans, baselines, from, to } = input;
  const prevSpans = input.prevSpans ?? [];
  const alerts = input.alerts ?? [];

  const calls = spans.filter((s) => s.kind === 'llm_call').length;
  const traces = new Set(spans.map((s) => s.trace_id)).size;
  const prevTraces = prevSpans.length
    ? new Set(prevSpans.map((s) => s.trace_id)).size
    : null;

  const factors = digestFactors(spans, prevSpans, baselines);
  const changes = digestChanges(spans, prevSpans, baselines, from);
  const alertGroups = digestAlerts(alerts);
  const flows = digestFlows(spans, baselines);
  const novel = digestNovel(spans);
  const fingerprinted = hasConfigFingerprint(spans);

  const outOfBand = factors.filter((f) => f.status === 'out_of_band');
  const yours = changes.filter((c) => c.marker.origin === 'yours');
  const provider = changes.filter((c) => c.marker.origin === 'provider');
  const yoursMoved = yours.filter((c) => c.moved.length > 0);

  let verdict: DigestVerdict;
  if (calls === 0) verdict = 'quiet';
  else if (yoursMoved.length > 0) verdict = 'your_change';
  else if (provider.length > 0) verdict = 'provider_change';
  else if (outOfBand.length >= 2 && yours.length === 0) verdict = 'silent_drift';
  else if (outOfBand.length >= 1) verdict = 'watch';
  else verdict = 'steady';

  // --- headline -------------------------------------------------------------
  let headline: string;
  switch (verdict) {
    case 'quiet':
      headline = 'No traffic in the last 24 hours.';
      break;
    case 'your_change': {
      const c = yoursMoved[yoursMoved.length - 1];
      headline = `You changed the ${c.marker.label.toLowerCase()} at ${hhmm(c.marker.t)}, and behaviour moved after it.`;
      break;
    }
    case 'provider_change': {
      const c = provider[provider.length - 1];
      headline = `The provider changed the ${c.marker.label.toLowerCase()} at ${hhmm(c.marker.t)}, with no change on your side.`;
      break;
    }
    case 'silent_drift':
      headline = `Silent drift: ${joinWords(outOfBand.map((f) => f.label))} left their normal range with nothing changed.`;
      break;
    case 'watch':
      headline =
        outOfBand.length === 1
          ? `One thing to watch: ${factorPhrase(outOfBand[0])}.`
          : `To watch: ${joinWords(outOfBand.map(factorPhrase))}.`;
      break;
    default:
      headline = `Steady day: ${plural(traces, 'conversation')}, and every behaviour factor stayed in its normal range.`;
  }

  // --- summary sentences ------------------------------------------------------
  const summary: string[] = [];
  if (calls > 0) {
    const trafficLine =
      prevTraces != null && prevTraces > 0
        ? `${plural(traces, 'conversation')} and ${plural(calls, 'model call')}, ${pct((traces - prevTraces) / prevTraces)} on the day before.`
        : `${plural(traces, 'conversation')} and ${plural(calls, 'model call')}.`;
    summary.push(trafficLine);
  }
  for (const c of changes) {
    const who = c.marker.origin === 'yours' ? 'You changed' : 'The provider changed';
    const what = `${who} the ${c.marker.label.toLowerCase()} at ${hhmm(c.marker.t)} (${c.marker.from} → ${c.marker.to})`;
    if (c.too_early) summary.push(`${what}; too few calls since to say what it did.`);
    else if (c.moved.length) summary.push(`${what}. After it: ${c.moved.join(', ')}.`);
    else summary.push(`${what}, and behaviour held steady.`);
  }
  if (outOfBand.length && verdict !== 'watch') {
    summary.push(`Ended the day out of range: ${joinWords(outOfBand.map(factorPhrase))}.`);
  }
  if (verdict === 'silent_drift' && !fingerprinted) {
    summary.push(
      "These spans don't carry the config fingerprint, so Pulse can't rule out a change on your side.",
    );
  }

  // --- look at -------------------------------------------------------------------
  const lookAt: string[] = [];
  for (const c of yoursMoved) {
    lookAt.push(
      `Check a few conversations after the ${c.marker.label.toLowerCase()} change at ${hhmm(c.marker.t)}. If the new behaviour is what you meant, reseed the baselines; if not, revert the change.`,
    );
  }
  for (const c of provider) {
    lookAt.push(
      `Compare a conversation from before and after ${hhmm(c.marker.t)}, when the provider moved ${c.marker.label.toLowerCase()} from ${c.marker.from} to ${c.marker.to}. Don't reseed the baselines for a change you didn't make.`,
    );
  }
  if (verdict === 'silent_drift' || verdict === 'watch') {
    const where = `Open the latest conversations where ${joinWords(outOfBand.map((f) => f.label))} ${outOfBand.length === 1 ? 'is' : 'are'} out of range.`;
    lookAt.push(
      yours.length === 0
        ? `${where} Nothing on your side changed, so don't reseed the baselines to quiet it.`
        : `${where} Your change today didn't move it, so don't reseed the baselines to quiet it.`,
    );
  }
  const critical = alertGroups.filter((g) => g.worst === 'critical');
  if (critical.length) {
    lookAt.push(
      `Review the critical alerts from ${joinWords(critical.map((g) => g.detector))}.`,
    );
  }
  if (novel.length) {
    lookAt.push(
      `${plural(novel.length, 'question')} had no good match in the knowledge base, like "${novel[0].query}". Add a doc or save it as an eval case.`,
    );
  }

  const day = to.slice(0, 10);
  const digest: Omit<Digest, 'markdown'> = {
    day,
    from,
    to,
    verdict,
    headline,
    summary,
    traffic: { traces, calls, prev_traces: prevTraces },
    changes,
    factors,
    alerts: alertGroups,
    flows,
    novel,
    look_at: lookAt,
    fingerprinted,
  };
  return { ...digest, markdown: digestMarkdown(digest) };
}

// ---- markdown ----------------------------------------------------------------------

const STATUS_WORD: Record<FactorStatus, string> = {
  no_data: 'no data',
  steady: 'in range',
  out_of_band: 'out of range',
};

export function digestMarkdown(d: Omit<Digest, 'markdown'>): string {
  const lines: string[] = [];
  lines.push(`# Pulse digest, ${d.day}`);
  lines.push('');
  lines.push(`**${d.headline}**`);
  lines.push('');
  for (const s of d.summary) lines.push(s);
  if (d.summary.length) lines.push('');

  if (d.look_at.length) {
    lines.push('## Look at');
    d.look_at.forEach((l, i) => lines.push(`${i + 1}. ${l}`));
    lines.push('');
  }

  if (d.traffic.calls > 0) {
    lines.push('## Behaviour factors');
    lines.push('| Factor | Day mean | End of day | vs normal | vs day before | Status |');
    lines.push('|---|---|---|---|---|---|');
    for (const f of d.factors) {
      if (f.status === 'no_data') continue;
      lines.push(
        `| ${f.label} | ${fmt(f.day_mean ?? 0)} | ${fmt(f.end_mean ?? 0)} | ${
          f.end_sigmas == null ? 'no band' : `${f.end_sigmas > 0 ? '+' : ''}${fmt(f.end_sigmas)}σ`
        } | ${f.vs_prev == null ? '–' : pct(f.vs_prev)} | ${STATUS_WORD[f.status]} |`,
      );
    }
    lines.push('');
  }

  lines.push('## Changes');
  if (d.changes.length === 0) {
    lines.push(
      'No change to prompt, model, tools or knowledge base, and none in the model or tier the provider reports.',
    );
  } else {
    for (const c of d.changes) {
      const who = c.marker.origin === 'yours' ? 'yours' : 'provider';
      const after = c.too_early
        ? 'too early to tell'
        : c.moved.length
          ? c.moved.join(', ')
          : 'behaviour held steady';
      lines.push(
        `- ${hhmm(c.marker.t)} · ${c.marker.label} (${who}): ${c.marker.from} → ${c.marker.to}. ${after}.`,
      );
    }
  }
  lines.push('');

  if (d.alerts.length) {
    lines.push('## Alerts');
    for (const g of d.alerts) {
      lines.push(`- ${g.detector} (${g.worst}, ${plural(g.count, 'time')}): ${g.latest_headline}`);
    }
    lines.push('');
  }

  if (d.flows.length) {
    lines.push('## Flows');
    lines.push(d.flows.map((f) => `${f.label} ${f.count}`).join(' · '));
    lines.push('');
  }

  if (d.novel.length) {
    lines.push('## Questions the knowledge base missed');
    for (const n of d.novel) {
      lines.push(`- "${n.query}" (nearest: ${n.nearest_doc}, ${Math.round(n.score * 100)}%)`);
    }
    lines.push('');
  }

  lines.push(`_Window: ${d.from} to ${d.to}._`);
  return lines.join('\n');
}
