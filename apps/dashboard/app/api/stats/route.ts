// GET /api/stats — computes the Observe tiles from the shared window of spans.
//
// Supports ?flow=<health flow> and ?journey=<journey id> to restrict to one
// slice. Each tile carries a `state` from lib/rules.ts — the same rule its
// detector uses — so a red tile on all traffic means the alert has fired.
import { NextRequest, NextResponse } from 'next/server';
import { recentSpans } from '@/lib/db';
import { loadBaselines } from '@/lib/baselines';
import { aggregatePerCall, aggregatePerTrace } from '@/lib/detectors';
import { filterSpans, parseSlice } from '@/lib/slices';
import { detectChangeMarkers } from '@/lib/changes';
import {
  WINDOW_MINUTES,
  FACTOR_RULES,
  pairedRule,
  toolMixRule,
  type RuleResult,
} from '@/lib/rules';
import { toolNamesFromSpans } from '@/lib/seed';
import { trafficFromSpans } from '@/lib/traffic';
import type { StatsResponse, TilePoint, TileStat } from '@/lib/types';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function emptyBand() {
  return { mean: 0, stddev: 1, n: 0 };
}

function reason(r: RuleResult, unit: string, what: string): string {
  if (r.state === 'muted') return 'Baseline still seeding';
  if (r.judged === 0) return `No ${unit} yet`;
  return `${r.outside} of the last ${r.judged} ${unit} ${what}`;
}

export async function GET(req: NextRequest) {
  const slice = parseSlice(req.nextUrl.searchParams);

  const all = await recentSpans(WINDOW_MINUTES);
  const baselines = loadBaselines();

  // Change markers come from every span in the window, before any filter: a
  // prompt change is a change for every slice, even one whose traces only
  // start after it.
  const changes = detectChangeMarkers(all);

  const spans = filterSpans(all, baselines, slice);
  const calls = aggregatePerCall(spans);
  const traces = aggregatePerTrace(spans);

  // --- 1. Turn count per task (per-trace) ---
  const turnPoints: TilePoint[] = traces.map((t) => ({
    t: t.last_ts,
    value: t.turn_count,
  }));
  const turnRule = FACTOR_RULES.turn_count(turnPoints.map((p) => p.value), baselines['turn_count']);
  const turnStat: TileStat = {
    points: turnPoints,
    band: baselines['turn_count'] ?? emptyBand(),
    state: turnRule.state,
    state_reason: reason(turnRule, 'traces', 'outside the band'),
  };

  // --- 2. Output tokens per call ---
  const outPoints: TilePoint[] = calls.map((c) => ({
    t: c.start_ts,
    value: c.output_tokens,
  }));
  const outRule = FACTOR_RULES.output_tokens(outPoints.map((p) => p.value), baselines['output_tokens']);
  const outStat: TileStat = {
    points: outPoints,
    band: baselines['output_tokens'] ?? emptyBand(),
    state: outRule.state,
    state_reason: reason(outRule, 'calls', 'above the band (4 fires the alert)'),
  };

  // --- 3. Input + cache_read paired tile ---
  const pairPoints: TilePoint[] = calls.map((c) => ({
    t: c.start_ts,
    value: c.input_tokens,
    companion: c.cache_read_tokens,
  }));
  const pairRule = pairedRule(
    pairPoints.map((p) => p.value),
    pairPoints.map((p) => p.companion ?? 0),
    baselines['input_tokens'],
    baselines['cache_read_tokens'],
  );
  const pairStat: TileStat = {
    points: pairPoints,
    band: baselines['input_tokens'] ?? emptyBand(),
    companion_band: baselines['cache_read_tokens'] ?? emptyBand(),
    state: pairRule.state,
    state_reason: reason(pairRule, 'calls', 'with input up and cache reads down'),
  };

  // --- 4. Latency with consecutive breach counter ---
  const latPoints: TilePoint[] = calls.map((c) => ({
    t: c.start_ts,
    value: c.latency_ms,
  }));
  const latBand = baselines['latency_ms'] ?? emptyBand();
  const latRule = FACTOR_RULES.latency_ms(latPoints.map((p) => p.value), baselines['latency_ms']);
  const latStat: TileStat & { consecutive_breaches: number } = {
    points: latPoints,
    band: latBand,
    consecutive_breaches: latRule.streak,
    state: latRule.state,
    state_reason:
      latRule.state === 'muted'
        ? 'Baseline still seeding'
        : `${latRule.streak} slow calls in a row right now (3 fires the alert)`,
  };

  // --- 5. Tool calls per task + composition ---
  const toolCountPoints: TilePoint[] = traces.map((t) => ({
    t: t.last_ts,
    value: t.tool_call_count,
  }));
  const toolRule = FACTOR_RULES.tool_call_count(toolCountPoints.map((p) => p.value), baselines['tool_call_count']);
  const toolStat: TileStat = {
    points: toolCountPoints,
    band: baselines['tool_call_count'] ?? emptyBand(),
    state: toolRule.state,
    state_reason: reason(toolRule, 'traces', 'outside the band'),
  };
  const compMap: Record<string, number> = {};
  for (const t of traces) for (const n of t.tool_names) compMap[n] = (compMap[n] ?? 0) + 1;
  const composition = Object.entries(compMap).map(([name, count]) => ({ name, count }));
  const { judged: _judged, ...toolMix } = toolMixRule(toolNamesFromSpans(spans), baselines);

  // --- 6a. Grounding % (retrieval-side: query↔doc similarity) ---
  const groundingSeries: TilePoint[] = traces
    .filter((t) => t.nearest_score != null)
    .map((t) => ({ t: t.last_ts, value: Math.round((t.nearest_score ?? 0) * 100) }));
  const groundingPct = groundingSeries.length
    ? groundingSeries[groundingSeries.length - 1].value
    : 0;

  // --- 6b. Judge score % (generation-side: answer↔context fidelity) ---
  // Sonnet scores 0-1; we display 0-100 to share a scale with the band.
  const judgePoints: TilePoint[] = spans
    .filter(
      (s) =>
        s.kind === 'judge' && typeof s.attrs?.['judge.score'] === 'number',
    )
    .map((s) => ({
      t: s.start_ts,
      value: Math.round((s.attrs['judge.score'] as number) * 100),
    }));
  const judgeRule = FACTOR_RULES.judge_score(judgePoints.map((p) => p.value), baselines['judge_score']);
  const judgeStat = {
    points: judgePoints,
    band: baselines['judge_score'] ?? emptyBand(),
    current: judgePoints.length ? judgePoints[judgePoints.length - 1].value : 0,
    state: judgeRule.state,
    state_reason: `${reason(judgeRule, 'answers', 'below the band')} · advisor note, no alert`,
  };

  // --- 7. Novel-Intent inbox ---
  const novel = traces
    .filter(
      (t) =>
        t.user_query &&
        t.nearest_score != null &&
        t.nearest_score < 0.45,
    )
    .slice(-25)
    .reverse()
    .map((t) => ({
      query: t.user_query!,
      nearest_doc: t.nearest_doc ?? 'unknown',
      score: t.nearest_score ?? 0,
      t: t.last_ts,
    }));

  // --- 8. Traditional strip, computed from the spans ---
  const traffic = trafficFromSpans(spans, WINDOW_MINUTES, new Date());

  // Output cost overlay for tile 2
  const outputCost: TilePoint[] = calls.map((c) => ({
    t: c.start_ts,
    value: c.cost_usd,
  }));

  const body: StatsResponse = {
    turn_count: turnStat,
    output_tokens: outStat,
    input_vs_cache: pairStat,
    latency_ms: latStat,
    tool_call_count: toolStat,
    tool_composition: composition,
    tool_mix: toolMix,
    grounding_pct: { current: groundingPct, series: groundingSeries },
    judge_score_pct: judgeStat,
    novel_intent: novel,
    traffic,
    output_cost: outputCost,
    changes,
    window_minutes: WINDOW_MINUTES,
  };
  return NextResponse.json(body);
}
