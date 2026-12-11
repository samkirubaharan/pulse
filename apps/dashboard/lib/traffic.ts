// The traditional strip — requests, errors, p95 latency — computed from the
// spans themselves.
//
// It used to print "Uptime 100.0%" and "Error rate 0.0%" as constants over a
// flat green sparkline, whatever the agent was doing. A failed model call is
// recorded on its llm_call span as an `error` attribute (apps/agent), so the
// error rate can be real. Uptime can't: pulse only sees requests that reached
// the agent, so a down agent looks like a quiet one. The strip shows request
// volume instead and says so.
//
// Pure module with type-only imports, for the tests.
import type { Span, TilePoint } from './types';

export function isErrorSpan(s: Span): boolean {
  const a = s.attrs ?? {};
  if (typeof a.error === 'string') return a.error.length > 0;
  if (a.error === true) return true;
  if (typeof a['error.type'] === 'string' && a['error.type']) return true;
  return a.status === 'error' || a['otel.status_code'] === 'ERROR';
}

export function p95(xs: number[]): number {
  if (xs.length === 0) return 0;
  const sorted = [...xs].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95));
  return sorted[idx];
}

export interface Traffic {
  p95_latency_ms: number;
  error_rate_pct: number | null;
  error_count: number;
  call_count: number;
  request_count: number;
  requests_per_hour: number;
  series: TilePoint[];
}

/**
 * Traffic over the window. Latency p95 counts only calls that succeeded, so a
 * fast failure doesn't make the model look quicker. The series is requests
 * (distinct traces) per bucket, BUCKETS buckets across the window.
 */
export function trafficFromSpans(spans: Span[], windowMinutes: number, now: Date, buckets = 24): Traffic {
  const calls = spans.filter((s) => s.kind === 'llm_call');
  const errors = calls.filter(isErrorSpan);
  const ok = calls.filter((s) => !isErrorSpan(s));
  const firstTs = new Map<string, string>();
  for (const s of spans) {
    const t = firstTs.get(s.trace_id);
    if (!t || s.start_ts < t) firstTs.set(s.trace_id, s.start_ts);
  }
  const end = now.getTime();
  const start = end - windowMinutes * 60_000;
  const width = (end - start) / buckets;
  const counts = new Array(buckets).fill(0);
  for (const ts of firstTs.values()) {
    const t = Date.parse(ts);
    if (!Number.isFinite(t) || t < start || t > end) continue;
    counts[Math.min(buckets - 1, Math.floor((t - start) / width))]++;
  }
  const series = counts.map((value, i) => ({ t: new Date(start + (i + 1) * width).toISOString(), value }));
  return {
    p95_latency_ms: p95(ok.map((s) => s.latency_ms)),
    error_rate_pct: calls.length ? (errors.length / calls.length) * 100 : null,
    error_count: errors.length,
    call_count: calls.length,
    request_count: firstTs.size,
    requests_per_hour: windowMinutes > 0 ? firstTs.size / (windowMinutes / 60) : 0,
    series,
  };
}
