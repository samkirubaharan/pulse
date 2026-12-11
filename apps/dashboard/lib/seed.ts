// Baseline seeding — pure maths, no file or database access, so it can be
// tested on Node's type stripping and shared by the startup seed and the
// "reseed after this change" step.
import type { Baselines, Baseline, Span } from './types';
import { TOOL_MIX_PREFIX } from './rules.ts';

export const DEFAULT_METRICS = [
  'turn_count',
  'output_tokens',
  'input_tokens',
  'cache_read_tokens',
  'latency_ms',
  'tool_call_count',
  'judge_score',
];

/** Fewest samples a metric needs before a reseed replaces its band. */
export const MIN_RESEED_SAMPLES = 10;

export function emptyBaselines(): Baselines {
  const b: Baselines = {};
  for (const m of DEFAULT_METRICS) b[m] = { mean: 0, stddev: 1, n: 0 };
  return b;
}

export function meanStd(xs: number[]): Baseline {
  const n = xs.length;
  if (n === 0) return { mean: 0, stddev: 1, n: 0 };
  const mean = xs.reduce((a, b) => a + b, 0) / n;
  if (n === 1) return { mean, stddev: Math.max(1, Math.abs(mean) * 0.1), n };
  const variance = xs.reduce((a, x) => a + (x - mean) * (x - mean), 0) / (n - 1);
  const stddev = Math.max(1e-6, Math.sqrt(variance));
  return { mean, stddev, n };
}

/**
 * Reduce spans into the metric vectors each baseline needs. Per-call metrics
 * (tokens, latency) use one sample per llm_call; per-trace metrics (turn_count,
 * tool_call_count) use one sample per distinct trace_id; judge_score comes from
 * judge spans (0-1 → 0-100 scale for display consistency with the tile).
 * tool_names holds one entry per tool_call, oldest first, for the tool mix.
 */
export function metricsFromSpans(spans: Span[]): Record<string, number[]> {
  const out: Record<string, number[]> = {
    turn_count: [],
    output_tokens: [],
    input_tokens: [],
    cache_read_tokens: [],
    latency_ms: [],
    tool_call_count: [],
    judge_score: [],
  };
  const perTrace: Record<string, { turns: number; toolCalls: number }> = {};
  const sorted = [...spans].sort((a, b) => a.start_ts.localeCompare(b.start_ts));
  for (const s of sorted) {
    const trace = (perTrace[s.trace_id] ??= { turns: 0, toolCalls: 0 });
    if (s.kind === 'llm_call') {
      const a = s.attrs ?? {};
      if (typeof a.output_tokens === 'number') out.output_tokens.push(a.output_tokens);
      if (typeof a.input_tokens === 'number') out.input_tokens.push(a.input_tokens);
      if (typeof a.cache_read_tokens === 'number') out.cache_read_tokens.push(a.cache_read_tokens);
      out.latency_ms.push(s.latency_ms);
      if (typeof a.turns_this_trace === 'number') trace.turns = Math.max(trace.turns, a.turns_this_trace);
      else trace.turns += 1;
    }
    if (s.kind === 'tool_call') trace.toolCalls += 1;
    if (s.kind === 'judge') {
      const score = s.attrs?.['judge.score'];
      if (typeof score === 'number') out.judge_score.push(score * 100);
    }
  }
  for (const t of Object.values(perTrace)) {
    out.turn_count.push(t.turns);
    out.tool_call_count.push(t.toolCalls);
  }
  return out;
}

export function toolNamesFromSpans(spans: Span[]): string[] {
  return spans
    .filter((s) => s.kind === 'tool_call')
    .sort((a, b) => a.start_ts.localeCompare(b.start_ts))
    .map((s) => (s.attrs?.['tool.name'] as string | undefined) ?? 'unknown');
}

export interface SeedResult {
  baselines: Baselines;
  /** Metrics whose band was recomputed from these spans. */
  updated: string[];
  /** Metrics that kept their previous band (too few samples). */
  kept: string[];
  /** Sample count per updated metric. */
  samples: Record<string, number>;
}

/**
 * Seed baselines from spans. Each metric keeps its most recent n samples.
 *
 * With `previous`, a metric with fewer than minSamples new samples keeps its
 * previous band instead of being reset — a reseed right after a change should
 * never wipe a band it can't yet replace.
 */
export function seedFromSpans(
  spans: Span[],
  opts: { n?: number; previous?: Baselines; minSamples?: number } = {},
): SeedResult {
  const n = opts.n ?? 50;
  const min = opts.minSamples ?? (opts.previous ? MIN_RESEED_SAMPLES : 0);
  const prev = opts.previous;
  const vectors = metricsFromSpans(spans);
  const b: Baselines = prev ? { ...prev } : emptyBaselines();
  const updated: string[] = [];
  const kept: string[] = [];
  const samples: Record<string, number> = {};
  for (const [metric, xs] of Object.entries(vectors)) {
    const keep = xs.slice(-n);
    if (prev && keep.length < min && prev[metric]) {
      kept.push(metric);
      continue;
    }
    b[metric] = meanStd(keep);
    updated.push(metric);
    samples[metric] = keep.length;
  }

  // Tool mix: one entry per tool, mean = share of the most recent calls.
  const names = toolNamesFromSpans(spans).slice(-Math.max(n, 20));
  if (!prev || names.length >= Math.max(min, 1)) {
    for (const k of Object.keys(b)) if (k.startsWith(TOOL_MIX_PREFIX)) delete b[k];
    if (names.length > 0) {
      const counts: Record<string, number> = {};
      for (const nm of names) counts[nm] = (counts[nm] ?? 0) + 1;
      for (const [nm, c] of Object.entries(counts)) {
        b[TOOL_MIX_PREFIX + nm] = { mean: c / names.length, stddev: 0, n: names.length };
      }
      updated.push('tool_mix');
      samples.tool_mix = names.length;
    }
  } else {
    kept.push('tool_mix');
  }
  return { baselines: b, updated, kept, samples };
}
