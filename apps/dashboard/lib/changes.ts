// Change markers — when did something change, and who changed it?
//
// LLM drift is the agent's behaviour shape moving (turns, tokens, cache, tool
// use, latency, judge score) without anything you'd call a release. Pulse
// already σ-bands that shape. This module answers the next question a
// developer asks when a band breaks: *did I cause this?*
//
// Every llm_call span carries two kinds of categorical fields:
//
//   yours     config.model, config.prompt(_hash), config.tools_hash,
//             config.kb_hash   — what the developer chose to run
//   provider  served.model, served.service_tier — what the provider says it
//             actually ran
//
// A marker is the call where one of those fields took a different value from
// the call before it. Any change is flagged: a categorical field has no σ.
// The advisor then reads the drift factors either side of a marker:
//
//   - after one of *your* changes  → "this is what your change did"; rebasing
//                                    the baseline is fine if you meant it
//   - after a *provider* change    → re-routing you didn't ask for
//   - drift with *no* marker       → silent drift; don't rebase it away
//
// Pure functions over spans, with type-only imports, so the tests run on
// Node's type stripping with no dependencies.
import type {
  Span,
  Baselines,
  AdvisorNote,
  ChangeField,
  ChangeMarker,
  ChangeOrigin,
} from './types';

const K = 2;
const K_LATENCY = 3;
const MIN_SAMPLES_FOR_BAND = 10;
/** Samples read on each side of a marker, and for the silent-drift window. */
export const CHANGE_WINDOW = 10;
/** Fewest samples on a side before a factor's before/after is reported. */
export const MIN_SIDE = 3;
/** |Δ| in σ above which a factor counts as "moved" after a change. */
const MOVED_SIGMAS = 1;
/** Without a baseline, |Δ| as a fraction of the before-mean that counts. */
const MOVED_FRACTION = 0.2;
/** Keep only the newest markers, so mixed traffic can't flood the charts. */
const MAX_MARKERS = 20;

// ---- Fields -----------------------------------------------------------------

function str(v: unknown): string | null {
  if (typeof v === 'string' && v.length > 0) return v;
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return null;
}

interface FieldSpec {
  field: ChangeField;
  label: string;
  origin: ChangeOrigin;
  read: (attrs: Record<string, any>) => string | null;
}

export const CHANGE_FIELDS: FieldSpec[] = [
  {
    field: 'prompt',
    label: 'System prompt',
    origin: 'yours',
    read: (a) => {
      const hash = str(a['config.prompt_hash']);
      // Older spans only carry the mode name; it is still a fair identity.
      const name = str(a['config.prompt']) ?? str(a.system_prompt_mode);
      if (hash) return name ? `${name} (${hash})` : hash;
      return name;
    },
  },
  {
    field: 'model',
    label: 'Model',
    origin: 'yours',
    read: (a) => str(a['config.model']) ?? str(a.model),
  },
  {
    field: 'tools',
    label: 'Tool set',
    origin: 'yours',
    read: (a) => str(a['config.tools_hash']),
  },
  {
    field: 'kb',
    label: 'Knowledge base',
    origin: 'yours',
    read: (a) => str(a['config.kb_hash']),
  },
  {
    field: 'served_model',
    label: 'Served model',
    origin: 'provider',
    read: (a) => str(a['served.model']),
  },
  {
    field: 'service_tier',
    label: 'Service tier',
    origin: 'provider',
    read: (a) => str(a['served.service_tier']),
  },
];

function llmCalls(spans: Span[]): Span[] {
  return spans
    .filter((s) => s.kind === 'llm_call')
    .sort((a, b) => a.start_ts.localeCompare(b.start_ts));
}

/** True when any llm_call span carries one of the developer-side fields. */
export function hasConfigFingerprint(spans: Span[]): boolean {
  return llmCalls(spans).some((s) =>
    ['config.prompt_hash', 'config.tools_hash', 'config.kb_hash'].some(
      (k) => str(s.attrs?.[k]) != null,
    ),
  );
}

// ---- Markers ----------------------------------------------------------------

/**
 * Walk llm_call spans in time order and emit a marker each time a field's
 * value differs from the previous call that carried it. A served-model change
 * on the same call as a requested-model change is the developer's doing, so
 * only the requested-model marker is kept.
 */
export function detectChangeMarkers(spans: Span[]): ChangeMarker[] {
  const last: Partial<Record<ChangeField, string>> = {};
  const out: ChangeMarker[] = [];

  for (const s of llmCalls(spans)) {
    const attrs = s.attrs ?? {};
    let found: ChangeMarker[] = [];
    for (const f of CHANGE_FIELDS) {
      const v = f.read(attrs);
      if (v == null) continue;
      const prev = last[f.field];
      if (prev != null && prev !== v) {
        found.push({
          t: s.start_ts,
          field: f.field,
          label: f.label,
          origin: f.origin,
          from: prev,
          to: v,
          trace_id: s.trace_id,
        });
      }
      last[f.field] = v;
    }
    if (found.some((m) => m.field === 'model')) {
      found = found.filter((m) => m.field !== 'served_model');
    }
    out.push(...found);
  }

  return out.slice(-MAX_MARKERS);
}

// ---- Drift factors either side of a marker ---------------------------------

export type FactorMetric =
  | 'turn_count'
  | 'output_tokens'
  | 'input_tokens'
  | 'cache_read_tokens'
  | 'latency_ms'
  | 'tool_call_count'
  | 'judge_score';

export const FACTOR_LABELS: Record<FactorMetric, string> = {
  turn_count: 'turns',
  output_tokens: 'output tokens',
  input_tokens: 'input tokens',
  cache_read_tokens: 'cache reads',
  latency_ms: 'latency',
  tool_call_count: 'tool calls',
  judge_score: 'judge score',
};

interface Sample {
  t: string;
  value: number;
}

/**
 * One time-ordered sample series per drift factor. Per-call factors come from
 * llm_call spans; turns and tool calls are per trace (stamped at the trace's
 * first span); judge score is per judge span, on the 0-100 scale the baseline
 * uses.
 */
export function factorSeries(spans: Span[]): Record<FactorMetric, Sample[]> {
  const out: Record<FactorMetric, Sample[]> = {
    turn_count: [],
    output_tokens: [],
    input_tokens: [],
    cache_read_tokens: [],
    latency_ms: [],
    tool_call_count: [],
    judge_score: [],
  };
  const traces = new Map<
    string,
    { t: string | null; turnsMax: number; llmCalls: number; toolCalls: number }
  >();

  const sorted = [...spans].sort((a, b) => a.start_ts.localeCompare(b.start_ts));
  for (const s of sorted) {
    let tr = traces.get(s.trace_id);
    if (!tr) {
      tr = { t: null, turnsMax: 0, llmCalls: 0, toolCalls: 0 };
      traces.set(s.trace_id, tr);
    }
    const a = s.attrs ?? {};
    if (s.kind === 'llm_call') {
      out.output_tokens.push({ t: s.start_ts, value: Number(a.output_tokens ?? 0) });
      out.input_tokens.push({ t: s.start_ts, value: Number(a.input_tokens ?? 0) });
      out.cache_read_tokens.push({
        t: s.start_ts,
        value: Number(a.cache_read_tokens ?? 0),
      });
      out.latency_ms.push({ t: s.start_ts, value: s.latency_ms });
      // A trace is stamped at its first model call: that's the call a
      // config change is marked on, so before/after splits traces cleanly.
      if (tr.t == null) tr.t = s.start_ts;
      tr.llmCalls += 1;
      const turns = Number(a.turns_this_trace ?? 0);
      if (turns > tr.turnsMax) tr.turnsMax = turns;
    }
    if (s.kind === 'tool_call') tr.toolCalls += 1;
    if (s.kind === 'judge' && typeof a['judge.score'] === 'number') {
      out.judge_score.push({ t: s.start_ts, value: a['judge.score'] * 100 });
    }
  }
  const stamped = [...traces.values()]
    .filter((tr): tr is typeof tr & { t: string } => tr.t != null)
    .sort((a, b) => a.t.localeCompare(b.t));
  for (const tr of stamped) {
    out.turn_count.push({ t: tr.t, value: tr.turnsMax || tr.llmCalls });
    out.tool_call_count.push({ t: tr.t, value: tr.toolCalls });
  }
  return out;
}

export interface FactorShift {
  metric: FactorMetric;
  before: number;
  after: number;
  delta: number;
  /** Δ in baseline σ; null when the baseline isn't active for this metric. */
  sigmas: number | null;
  n_before: number;
  n_after: number;
}

const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;

/**
 * Compare each drift factor's mean over the last `window` samples before the
 * marker with the first `window` at or after it (and before `until`, the next
 * marker, so two changes aren't blended). Factors with fewer than MIN_SIDE
 * samples on either side are left out.
 */
export function compareAroundMarker(
  spans: Span[],
  marker: Pick<ChangeMarker, 't'>,
  baselines: Baselines,
  opts: { window?: number; until?: string | null } = {},
): FactorShift[] {
  const window = opts.window ?? CHANGE_WINDOW;
  const series = factorSeries(spans);
  const out: FactorShift[] = [];
  for (const metric of Object.keys(series) as FactorMetric[]) {
    const xs = series[metric];
    const before = xs.filter((x) => x.t < marker.t).slice(-window);
    const after = xs
      .filter((x) => x.t >= marker.t && (!opts.until || x.t < opts.until))
      .slice(0, window);
    if (before.length < MIN_SIDE || after.length < MIN_SIDE) continue;
    const b = mean(before.map((x) => x.value));
    const a = mean(after.map((x) => x.value));
    const band = baselines[metric];
    const sigmas =
      band && band.n >= MIN_SAMPLES_FOR_BAND && band.stddev > 0
        ? (a - b) / band.stddev
        : null;
    out.push({
      metric,
      before: b,
      after: a,
      delta: a - b,
      sigmas,
      n_before: before.length,
      n_after: after.length,
    });
  }
  return out;
}

export function hasMoved(s: FactorShift): boolean {
  if (s.sigmas != null) return Math.abs(s.sigmas) >= MOVED_SIGMAS;
  if (s.before === 0) return s.after !== 0;
  return Math.abs(s.delta / s.before) >= MOVED_FRACTION;
}

/** 1234 → "1234", 80 → "80", 12.34 → "12.3", 1.234 → "1.23". */
function fmtNum(x: number): string {
  const abs = Math.abs(x);
  const digits = abs >= 100 ? 0 : abs >= 10 ? 1 : 2;
  return String(Number(x.toFixed(digits)));
}

/** "turns +1.2 (+2.4σ)" or, with no baseline, "turns +1.2 (+40%)". */
export function describeShift(s: FactorShift): string {
  const sign = s.delta > 0 ? '+' : '';
  const unit = s.metric === 'latency_ms' ? 'ms' : s.metric === 'judge_score' ? ' pts' : '';
  const rel =
    s.sigmas != null
      ? `${s.sigmas > 0 ? '+' : ''}${s.sigmas.toFixed(1)}σ`
      : s.before !== 0
      ? `${s.delta > 0 ? '+' : ''}${Math.round((s.delta / Math.abs(s.before)) * 100)}%`
      : 'new';
  return `${FACTOR_LABELS[s.metric]} ${sign}${fmtNum(s.delta)}${unit} (${rel})`;
}

// ---- Silent drift -----------------------------------------------------------

export interface OutOfBand {
  metric: FactorMetric;
  recent: number;
  band: { mean: number; stddev: number };
  sigmas: number;
}

/**
 * Drift factors whose mean over the last `window` samples sits outside their
 * σ-band (k=2, k=3 for latency). A mean, not single samples, so one noisy call
 * never counts.
 */
export function outOfBandFactors(
  spans: Span[],
  baselines: Baselines,
  window = CHANGE_WINDOW,
): OutOfBand[] {
  const series = factorSeries(spans);
  const out: OutOfBand[] = [];
  for (const metric of Object.keys(series) as FactorMetric[]) {
    const band = baselines[metric];
    if (!band || band.n < MIN_SAMPLES_FOR_BAND || band.stddev <= 0) continue;
    const recent = series[metric].slice(-window);
    if (recent.length < window) continue;
    const m = mean(recent.map((x) => x.value));
    const sigmas = (m - band.mean) / band.stddev;
    const k = metric === 'latency_ms' ? K_LATENCY : K;
    if (Math.abs(sigmas) > k) {
      out.push({ metric, recent: m, band: { mean: band.mean, stddev: band.stddev }, sigmas });
    }
  }
  return out;
}

// ---- Advisor notes ----------------------------------------------------------

function hhmm(iso: string): string {
  return iso.slice(11, 16) + ' UTC';
}

function shortValue(v: string): string {
  return v.length > 48 ? v.slice(0, 47) + '…' : v;
}

/**
 * Advisor notes that read drift through the change markers:
 *
 *   1. Your latest change, and which drift factors moved after it.
 *   2. Each provider-side change (served model / tier) in the window.
 *   3. Silent drift — two or more factors out of band, no marker at all.
 */
export function changeNotes(spans: Span[], baselines: Baselines): AdvisorNote[] {
  const notes: AdvisorNote[] = [];
  const markers = detectChangeMarkers(spans);
  const nextAfter = (m: ChangeMarker) =>
    markers.find((x) => x.t > m.t)?.t ?? null;

  // 1. Your latest change.
  const yours = markers.filter((m) => m.origin === 'yours');
  const latest = yours[yours.length - 1];
  if (latest) {
    const shifts = compareAroundMarker(spans, latest, baselines, {
      until: nextAfter(latest),
    });
    const moved = shifts.filter(hasMoved);
    const title = `${latest.label} changed: ${shortValue(latest.from)} → ${shortValue(latest.to)}`;
    if (shifts.length === 0) {
      notes.push({
        kind: 'change_impact',
        severity: 'info',
        metric_name: `change.${latest.field}`,
        title,
        body: `Marked at ${hhmm(latest.t)}. Not enough calls on both sides yet to say what it did — Pulse compares the ${CHANGE_WINDOW} calls before with the ${CHANGE_WINDOW} after.`,
      });
    } else if (moved.length === 0) {
      notes.push({
        kind: 'change_impact',
        severity: 'info',
        metric_name: `change.${latest.field}`,
        title,
        body: `Marked at ${hhmm(latest.t)}. No drift factor moved by ${MOVED_SIGMAS}σ or more afterwards (${shifts.map(describeShift).join(', ')}). Behaviour-neutral so far.`,
      });
    } else {
      const big = moved.some((s) => s.sigmas != null && Math.abs(s.sigmas) >= K);
      notes.push({
        kind: 'change_impact',
        severity: big ? 'warn' : 'info',
        metric_name: `change.${latest.field}`,
        title,
        body: `Marked at ${hhmm(latest.t)}. Since then: ${moved.map(describeShift).join(', ')}. This shift follows your change, so it isn't silent drift. If it's what you meant, reseed the baselines so the new shape becomes normal; if not, revert and watch the tiles come back.`,
      });
    }
  }

  // 2. Provider-side changes — any change in a categorical field is flagged.
  for (const m of markers.filter((x) => x.origin === 'provider').slice(-3)) {
    const shifts = compareAroundMarker(spans, m, baselines, { until: nextAfter(m) });
    const moved = shifts.filter(hasMoved);
    notes.push({
      kind: 'drift_signature',
      severity: 'warn',
      metric_name: `change.${m.field}`,
      title: `Provider changed the ${m.label.toLowerCase()}: ${shortValue(m.from)} → ${shortValue(m.to)}`,
      body: `From ${hhmm(m.t)} the provider reports ${m.label.toLowerCase()} ${m.to} where it reported ${m.from} before, with no change in what you requested. ${
        moved.length
          ? `Since then: ${moved.map(describeShift).join(', ')}.`
          : 'No drift factor has moved by 1σ yet.'
      } Keep the affected traces for comparison, and don't reseed the baselines on this alone.`,
    });
  }

  // 3. Silent drift — the fingerprint with nothing to blame.
  if (markers.length === 0) {
    const oob = outOfBandFactors(spans, baselines);
    if (oob.length >= 2) {
      const list = oob
        .map(
          (o) =>
            `${FACTOR_LABELS[o.metric]} ${fmtNum(o.recent)} vs ${fmtNum(o.band.mean)} (${o.sigmas > 0 ? '+' : ''}${o.sigmas.toFixed(1)}σ)`,
        )
        .join(', ');
      const why = hasConfigFingerprint(spans)
        ? 'Your prompt, tools, model and knowledge base are unchanged in this window, and the provider reports the same model and tier.'
        : "These spans carry no config.* fingerprint, so Pulse can't rule out a change on your side — stamp prompt, tools and KB hashes on llm_call spans to make this call.";
      notes.push({
        kind: 'drift_signature',
        severity: 'warn',
        metric_name: 'silent_drift',
        title: 'Silent drift: behaviour moved with nothing changed',
        body: `${oob.length} drift factors are out of band over the last ${CHANGE_WINDOW} samples: ${list}. ${why} Don't reseed the baselines to make this go away. Open the worst traces and promote their queries to Verify, so the next run shows whether it holds.`,
      });
    }
  }

  return notes;
}
