// One rule, one window — shared by the Observe tiles, the detectors behind
// Alerts, the advisor and the digest, so a red chart and an alert always mean
// the same thing.
//
// Before this module each screen had its own idea of "out of range": a tile
// went red on 2 of its last 3 points, Chattiness needed 4 of the last 10, and
// the screens read 15 minutes, 60 minutes or 24 hours of spans. A chart could
// be red with no alert. Now:
//
//   window  every screen reads the same WINDOW_MINUTES of spans (24h unless
//           PULSE_WINDOW_MINUTES says otherwise). Per-trace event detectors
//           (KB bypass, low grounding, injection) only look at the last
//           EVENT_WINDOW_MINUTES so an old trace doesn't re-alert all day.
//   rule    a factor is judged on its last TAIL samples against its σ-band.
//           "breach" is exactly when its detector fires; "warn" is halfway
//           there (e.g. 2 of the last 10 calls out where 4 fires), so healthy
//           noise — one stray sample — doesn't light a tile.
//
// Pure functions with type-only imports, so the tests run on Node's type
// stripping with nothing to install.
import type { Baseline } from './types';

export const WINDOW_MINUTES = (() => {
  const raw = Number(
    (typeof process !== 'undefined' && process.env?.PULSE_WINDOW_MINUTES) || 1440,
  );
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 1440;
})();
export const EVENT_WINDOW_MINUTES = 15;

export const K = 2;
export const K_LATENCY = 3;
export const MIN_SAMPLES_FOR_BAND = 10;
/** Samples a factor is judged on. */
export const TAIL = 10;
/** Share of the tail outside the band that counts as a breach. */
export const BREACH_SHARE = 0.4;
/** Fewest samples before a share rule can fire. */
export const MIN_SAMPLES = 5;
/** Consecutive slow calls that count as a latency breach. */
export const STREAK = 3;
/** Samples outside the band that count as a warning (share and paired rules). */
export const WARN_OUTSIDE = 2;

export type BandState = 'muted' | 'ok' | 'warn' | 'breach';
export type Direction = 'up' | 'down' | 'both';

export interface RuleResult {
  state: BandState;
  /** Samples in the tail outside the band. */
  outside: number;
  /** Samples judged. */
  judged: number;
  /** Mean of the judged samples. */
  mean: number | null;
}

export function windowLabel(minutes = WINDOW_MINUTES): string {
  if (minutes % 1440 === 0) {
    const d = minutes / 1440;
    return d === 1 ? 'last 24 hours' : `last ${d} days`;
  }
  if (minutes % 60 === 0) {
    const h = minutes / 60;
    return h === 1 ? 'last hour' : `last ${h} hours`;
  }
  return `last ${minutes} minutes`;
}

export function hasBand(b: Baseline | undefined): b is Baseline {
  return !!b && b.n >= MIN_SAMPLES_FOR_BAND && b.stddev > 0;
}

function outside(x: number, b: Baseline, k: number, dir: Direction): boolean {
  const hi = b.mean + k * b.stddev;
  const lo = b.mean - k * b.stddev;
  if (dir === 'up') return x > hi;
  if (dir === 'down') return x < lo;
  return x > hi || x < lo;
}

const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

/**
 * Share rule (output tokens): a breach when at least BREACH_SHARE of the last
 * TAIL samples sit outside the band, with at least MIN_SAMPLES samples.
 */
export function shareRule(
  values: number[],
  b: Baseline | undefined,
  k = K,
  dir: Direction = 'up',
): RuleResult {
  const tail = values.slice(-TAIL);
  if (!hasBand(b)) return { state: 'muted', outside: 0, judged: tail.length, mean: avg(tail) };
  const out = tail.filter((x) => outside(x, b, k, dir)).length;
  const breach = tail.length >= MIN_SAMPLES && out >= Math.ceil(tail.length * BREACH_SHARE);
  return {
    state: breach ? 'breach' : out >= WARN_OUTSIDE ? 'warn' : 'ok',
    outside: out,
    judged: tail.length,
    mean: avg(tail),
  };
}

/**
 * Paired rule (input vs cache reads): the share rule, counting only samples
 * where input is above its band AND cache reads are below theirs.
 */
export function pairedRule(
  inputs: number[],
  caches: number[],
  bi: Baseline | undefined,
  bc: Baseline | undefined,
  k = K,
): RuleResult {
  const n = Math.min(inputs.length, caches.length);
  const ti = inputs.slice(n === inputs.length ? 0 : inputs.length - n).slice(-TAIL);
  const tc = caches.slice(n === caches.length ? 0 : caches.length - n).slice(-TAIL);
  if (!hasBand(bi) || !hasBand(bc))
    return { state: 'muted', outside: 0, judged: ti.length, mean: avg(ti) };
  let paired = 0;
  for (let i = 0; i < ti.length; i++) {
    if (outside(ti[i], bi, k, 'up') && outside(tc[i], bc, k, 'down')) paired++;
  }
  const breach = ti.length >= MIN_SAMPLES && paired >= Math.ceil(ti.length * BREACH_SHARE);
  return {
    state: breach ? 'breach' : paired >= WARN_OUTSIDE ? 'warn' : 'ok',
    outside: paired,
    judged: ti.length,
    mean: avg(ti),
  };
}

/**
 * Streak rule (latency): a breach when the latest STREAK or more samples in a
 * row are above the band. A streak that has already recovered is history,
 * not a current breach.
 */
export function streakRule(values: number[], b: Baseline | undefined, k = K_LATENCY): RuleResult & { streak: number } {
  const tail = values.slice(-TAIL);
  if (!hasBand(b)) return { state: 'muted', outside: 0, judged: tail.length, mean: avg(tail), streak: 0 };
  let streak = 0;
  for (let i = values.length - 1; i >= 0 && outside(values[i], b, k, 'up'); i--) streak++;
  const out = tail.filter((x) => outside(x, b, k, 'up')).length;
  return {
    state: streak >= STREAK ? 'breach' : streak > 0 ? 'warn' : 'ok',
    outside: out,
    judged: tail.length,
    mean: avg(tail),
    streak,
  };
}

/**
 * Mean rule (turns, tool calls, judge score): a breach when the mean of the
 * last TAIL samples sits outside the band, with a full tail; a warning when
 * it sits outside half the band.
 */
export function meanRule(
  values: number[],
  b: Baseline | undefined,
  k = K,
  dir: Direction = 'both',
): RuleResult {
  const tail = values.slice(-TAIL);
  const m = avg(tail);
  if (!hasBand(b)) return { state: 'muted', outside: 0, judged: tail.length, mean: m };
  const out = tail.filter((x) => outside(x, b, k, dir)).length;
  const breach = tail.length >= TAIL && m != null && outside(m, b, k, dir);
  const warn = m != null && tail.length >= MIN_SAMPLES && outside(m, b, k / 2, dir);
  return { state: breach ? 'breach' : warn ? 'warn' : 'ok', outside: out, judged: tail.length, mean: m };
}

/**
 * The rule each drift factor is judged by. The tiles, the detectors and the
 * digest all go through this table.
 */
export const FACTOR_RULES = {
  output_tokens: (v: number[], b?: Baseline) => shareRule(v, b, K, 'up'),
  latency_ms: (v: number[], b?: Baseline) => streakRule(v, b, K_LATENCY),
  turn_count: (v: number[], b?: Baseline) => meanRule(v, b, K, 'up'),
  tool_call_count: (v: number[], b?: Baseline) => meanRule(v, b, K, 'both'),
  judge_score: (v: number[], b?: Baseline) => meanRule(v, b, K, 'down'),
} as const;

// ---- Tool mix ------------------------------------------------------------------
// The tool mix is a distribution, not a number, so its baseline is stored as
// one entry per tool: baselines['tool_mix:<name>'] = { mean: share, n: calls }.

export const TOOL_MIX_PREFIX = 'tool_mix:';
/** Tool calls the recent mix is judged on. */
export const TOOL_MIX_TAIL = 20;
export const JSD_WARN = 0.1;
export const JSD_CRITICAL = 0.3;

export function toolMixFromNames(names: string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const n of names) out[n] = (out[n] ?? 0) + 1;
  const total = names.length || 1;
  for (const k of Object.keys(out)) out[k] /= total;
  return out;
}

/** The baseline tool mix, or null when fewer than TOOL_MIX_TAIL calls seeded it. */
export function baselineToolMix(
  baselines: Record<string, Baseline>,
): { mix: Record<string, number>; n: number } | null {
  const mix: Record<string, number> = {};
  let n = 0;
  for (const [k, b] of Object.entries(baselines)) {
    if (!k.startsWith(TOOL_MIX_PREFIX)) continue;
    mix[k.slice(TOOL_MIX_PREFIX.length)] = b.mean;
    n = Math.max(n, b.n);
  }
  if (Object.keys(mix).length === 0 || n < TOOL_MIX_TAIL) return null;
  return { mix, n };
}

/** Jensen–Shannon divergence in bits (0..1), plus the tool that moved most. */
export function jsd(
  p: Record<string, number>,
  q: Record<string, number>,
): { jsd: number; worst: string; delta: number } {
  const keys = [...new Set([...Object.keys(p), ...Object.keys(q)])].sort();
  const pp = keys.map((k) => (p[k] ?? 0) + 1e-9);
  const qq = keys.map((k) => (q[k] ?? 0) + 1e-9);
  const m = pp.map((x, i) => 0.5 * (x + qq[i]));
  const kl = (a: number[], b: number[]) => a.reduce((acc, ai, i) => acc + ai * Math.log2(ai / b[i]), 0);
  const d = 0.5 * kl(pp, m) + 0.5 * kl(qq, m);
  let worst = keys[0] ?? 'unknown';
  let delta = 0;
  keys.forEach((k, i) => {
    const dd = Math.abs(qq[i] - pp[i]);
    if (dd > delta) {
      delta = dd;
      worst = k;
    }
  });
  return { jsd: Math.max(0, d), worst, delta };
}

export interface ToolMixResult {
  state: BandState;
  jsd: number | null;
  worst: string | null;
  /** Share of calls for the most-moved tool, before and now (0–1). */
  was: number | null;
  now: number | null;
  against: 'baseline' | 'window' | null;
  judged: number;
}

/**
 * Tool-mix rule (behavioural shift): the last TOOL_MIX_TAIL tool calls against
 * the seeded baseline mix by JSD; a breach at JSD_WARN (the alert fires),
 * a warning at half that. With no seeded mix it compares the two halves of
 * the window instead, as the detector always used to.
 */
export function toolMixRule(names: string[], baselines: Record<string, Baseline>): ToolMixResult {
  const none: ToolMixResult = { state: 'muted', jsd: null, worst: null, was: null, now: null, against: null, judged: names.length };
  if (names.length < TOOL_MIX_TAIL) return none;
  const base = baselineToolMix(baselines);
  let p: Record<string, number>;
  let q: Record<string, number>;
  let against: 'baseline' | 'window';
  if (base) {
    p = base.mix;
    q = toolMixFromNames(names.slice(-TOOL_MIX_TAIL));
    against = 'baseline';
  } else {
    const mid = Math.floor(names.length / 2);
    p = toolMixFromNames(names.slice(0, mid));
    q = toolMixFromNames(names.slice(mid));
    against = 'window';
  }
  const d = jsd(p, q);
  return {
    state: d.jsd >= JSD_WARN ? 'breach' : d.jsd >= JSD_WARN / 2 ? 'warn' : 'ok',
    jsd: d.jsd,
    worst: d.worst,
    was: p[d.worst] ?? 0,
    now: q[d.worst] ?? 0,
    against,
    judged: against === 'baseline' ? TOOL_MIX_TAIL : names.length,
  };
}
