// Shared types for the dashboard. Mirrors the schema that the ingestion route
// (zod) accepts, plus derived views the detectors / UI need.

export type SpanKind = 'retrieval' | 'tool_call' | 'llm_call' | 'judge';

export interface Span {
  trace_id: string;
  span_id: string;
  parent_span_id: string | null;
  kind: SpanKind;
  start_ts: string; // ISO
  end_ts: string; // ISO
  latency_ms: number;
  attrs: Record<string, any>;
}

export interface Baseline {
  mean: number;
  stddev: number;
  n: number;
}

export type Baselines = Record<string, Baseline>;

export type Severity = 'info' | 'warn' | 'critical';
export type AlertStatus = 'open' | 'acked' | 'resolved';

export interface Alert {
  id?: number;
  detector: string;
  severity: Severity;
  headline: string;
  where_text?: string | null;
  why_text?: string | null;
  metric_name?: string | null;
  metric_value?: number | null;
  metric_mean?: number | null;
  metric_stddev?: number | null;
  companion_metric_name?: string | null;
  companion_metric_value?: number | null;
  trace_id?: string | null;
  created_at?: string;
  status?: AlertStatus;
  acked_at?: string | null;
  resolved_at?: string | null;
  resolution_note?: string | null;
  flow?: string | null;
}

export type EvalPriority = 'low' | 'medium' | 'high';
export type EvalStatus = 'draft' | 'ready' | 'passing' | 'failing' | 'archived';
export type EvalSource = 'alert' | 'novel_intent' | 'manual' | 'injection';

export interface EvalCase {
  id?: number;
  title: string;
  user_query: string;
  expected_behavior?: string | null;
  source: EvalSource;
  source_ref?: string | null;
  tags?: string[];
  priority?: EvalPriority;
  status?: EvalStatus;
  trace_id?: string | null;
  created_at?: string;
}

export type AdvisorKind =
  | 'change_impact'
  | 'eval_candidate'
  | 'baseline_rebase'
  | 'kb_gap'
  | 'drift_signature'
  | 'cost_optimisation'
  | 'coverage_gap';

export type AdvisorStatus = 'open' | 'dismissed' | 'actioned';

export interface AdvisorNote {
  id?: number;
  kind: AdvisorKind;
  title: string;
  body: string;
  metric_name?: string | null;
  severity?: Severity;
  status?: AdvisorStatus;
  created_at?: string;
}

export type Flow =
  | 'all'
  | 'healthy'
  | 'drift'
  | 'novel'
  | 'adversarial'
  | 'tool-heavy';

export interface FlowSummary {
  flow: Flow;
  label: string;
  trace_count: number;
  mean_judge_score: number | null;
  mean_grounding: number | null;
  alert_count: number;
}

export interface TilePoint {
  t: string; // ISO timestamp
  value: number;
  companion?: number; // used for input vs cache_read pair
}

export interface JourneySummary {
  journey: string; // nearest KB doc stem, or 'no-match' / 'no-retrieval'
  label: string;
  trace_count: number;
  /** Traces in this journey per health flow. */
  health: Record<Exclude<Flow, 'all'>, number>;
  mean_judge_score: number | null;
  alert_count: number;
}

export interface FlowsResponse {
  window_minutes: number;
  /** Health flows within the selected journey (or all journeys). */
  flows: FlowSummary[];
  /** Every journey in the window, busiest first, with its health mix. */
  journeys: JourneySummary[];
}

/** Tile state from lib/rules.ts — the same rule the detector uses. */
export type BandState = 'muted' | 'ok' | 'warn' | 'breach';

export interface TileStat {
  points: TilePoint[];
  band: { mean: number; stddev: number; n: number };
  companion_band?: { mean: number; stddev: number; n: number };
  /** Set by /api/stats from the shared rule; breach = its detector fires. */
  state?: BandState;
  /** One line on why, e.g. "4 of the last 10 calls above the band". */
  state_reason?: string;
}

export interface StatsResponse {
  turn_count: TileStat;
  output_tokens: TileStat;
  input_vs_cache: TileStat; // value = input_tokens, companion = cache_read_tokens
  latency_ms: TileStat & { consecutive_breaches: number };
  tool_call_count: TileStat;
  tool_composition: { name: string; count: number }[];
  /** Behavioural-shift rule on the tool mix (same rule as the detector). */
  tool_mix: {
    state: BandState;
    jsd: number | null;
    worst: string | null;
    was: number | null;
    now: number | null;
    against: 'baseline' | 'window' | null;
  };
  grounding_pct: { current: number; series: TilePoint[] }; // retrieval-side grounding
  judge_score_pct: TileStat & { current: number }; // generation-side grounding (Sonnet judge, 0-100)
  novel_intent: { query: string; nearest_doc: string; score: number; t: string }[];
  traffic: {
    p95_latency_ms: number;
    /** Share of LLM calls whose span recorded an error, 0–100; null with no calls. */
    error_rate_pct: number | null;
    error_count: number;
    call_count: number;
    request_count: number; // traces
    /** Traces per hour over the window. */
    requests_per_hour: number;
    /** Requests per bucket across the window, for the sparkline. */
    series: TilePoint[];
  };
  /** Minutes of spans every screen reads (lib/rules.ts WINDOW_MINUTES). */
  window_minutes: number;
  output_cost: TilePoint[]; // $ overlay on output tokens tile
  changes: ChangeMarker[]; // config changes in the window, oldest first
}

// ---- Change markers --------------------------------------------------------
// A change marker is the moment one categorical field on the llm_call spans
// took a value it hadn't had before in the window. "yours" fields are the ones
// the developer controls (prompt, tools, requested model, KB); "provider"
// fields are what the provider reports it actually ran (served model, tier).
// Drift with no marker at all is silent drift.

export type ChangeOrigin = 'yours' | 'provider';

export type ChangeField =
  | 'model'
  | 'prompt'
  | 'tools'
  | 'kb'
  | 'served_model'
  | 'service_tier';

export interface ChangeMarker {
  t: string; // ISO start_ts of the first span that carried the new value
  field: ChangeField;
  label: string; // human name, e.g. "System prompt"
  origin: ChangeOrigin;
  from: string; // previous value, display form
  to: string; // new value, display form
  trace_id: string;
}

// ---- Reseed history ----------------------------------------------------------
// One entry each time the bands were reset after a change of your own, so a
// reset is never silent: when, from which point, and why.
export interface ReseedEntry {
  at: string; // when the reseed ran
  since: string; // first span used (the change marker's time)
  reason: string; // what changed, in the developer's words or the marker's
  marker?: { field: string; from: string; to: string } | null;
  updated: string[];
  kept: string[];
  samples: Record<string, number>;
}
