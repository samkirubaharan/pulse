// Change-marker tests. Same setup as detectors.test.ts: Node's built-in test
// runner with type stripping, no dependencies.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  detectChangeMarkers,
  compareAroundMarker,
  outOfBandFactors,
  changeNotes,
  hasConfigFingerprint,
  describeShift,
} from '../apps/dashboard/lib/changes.ts';
import { shortHash } from '../packages/telemetry/src/fingerprint.ts';
import type { Span, Baselines } from '../apps/dashboard/lib/types.ts';

// ---- fixtures ----------------------------------------------------------------

let seq = 0;
function ts(i: number): string {
  return new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString();
}

const HEALTHY = {
  'config.model': 'claude-haiku-4-5',
  'config.prompt': 'healthy',
  'config.prompt_hash': 'aaaaaaaaaa',
  'config.tools_hash': 'tttttttttt',
  'config.kb_hash': 'kkkkkkkkkk',
  'served.model': 'claude-haiku-4-5-20251001',
  'served.service_tier': 'standard',
};
const NERFED = { ...HEALTHY, 'config.prompt': 'nerfed', 'config.prompt_hash': 'bbbbbbbbbb' };

/**
 * One trace: a single llm_call carrying `config`, `tools` tool calls and,
 * optionally, a judge span. Each trace takes a block of timestamps so the
 * spans of one trace never interleave with the next.
 */
function trace(
  config: Record<string, any>,
  m: { out?: number; inp?: number; cache?: number; lat?: number; turns?: number; tools?: number; judge?: number } = {},
): Span[] {
  const id = `t${seq}`;
  const base = seq;
  seq += 10;
  const spans: Span[] = [
    {
      trace_id: id,
      span_id: `${id}-llm`,
      parent_span_id: null,
      kind: 'llm_call',
      start_ts: ts(base),
      end_ts: ts(base),
      latency_ms: m.lat ?? 1000,
      attrs: {
        ...config,
        output_tokens: m.out ?? 200,
        input_tokens: m.inp ?? 1000,
        cache_read_tokens: m.cache ?? 500,
        turns_this_trace: m.turns ?? 1,
      },
    },
  ];
  for (let i = 0; i < (m.tools ?? 1); i++) {
    spans.push({
      trace_id: id,
      span_id: `${id}-tool${i}`,
      parent_span_id: null,
      kind: 'tool_call',
      start_ts: ts(base + 1 + i),
      end_ts: ts(base + 1 + i),
      latency_ms: 10,
      attrs: { 'tool.name': 'search_schedule' },
    });
  }
  if (m.judge != null) {
    spans.push({
      trace_id: id,
      span_id: `${id}-judge`,
      parent_span_id: null,
      kind: 'judge',
      start_ts: ts(base + 8),
      end_ts: ts(base + 8),
      latency_ms: 500,
      attrs: { 'judge.score': m.judge },
    });
  }
  return spans;
}

function many(n: number, config: Record<string, any>, m: Parameters<typeof trace>[1] = {}): Span[] {
  const out: Span[] = [];
  for (let i = 0; i < n; i++) out.push(...trace(config, m));
  return out;
}

const band = (mean: number, stddev: number, n = 50) => ({ mean, stddev, n });
const BASE: Baselines = {
  output_tokens: band(200, 20),
  input_tokens: band(1000, 100),
  cache_read_tokens: band(500, 50),
  latency_ms: band(1000, 100),
  turn_count: band(1, 0.3),
  tool_call_count: band(1, 0.3),
  judge_score: band(90, 4),
};

// ---- markers -----------------------------------------------------------------

test('no markers while the config holds steady', () => {
  assert.deepEqual(detectChangeMarkers(many(15, HEALTHY)), []);
});

test('a prompt change is marked once, on the first call that carries it', () => {
  const before = many(10, HEALTHY);
  const after = many(10, NERFED);
  const markers = detectChangeMarkers([...before, ...after]);
  assert.equal(markers.length, 1);
  const [m] = markers;
  assert.equal(m.field, 'prompt');
  assert.equal(m.origin, 'yours');
  assert.equal(m.from, 'healthy (aaaaaaaaaa)');
  assert.equal(m.to, 'nerfed (bbbbbbbbbb)');
  assert.equal(m.trace_id, after[0].trace_id);
  assert.equal(m.t, after[0].start_ts);
});

test('reverting the prompt is a change too', () => {
  const spans = [...many(5, HEALTHY), ...many(5, NERFED), ...many(5, HEALTHY)];
  const markers = detectChangeMarkers(spans);
  assert.deepEqual(
    markers.map((m) => [m.field, m.to]),
    [
      ['prompt', 'nerfed (bbbbbbbbbb)'],
      ['prompt', 'healthy (aaaaaaaaaa)'],
    ],
  );
});

test('a served-model change with no requested-model change is a provider marker', () => {
  const rerouted = { ...HEALTHY, 'served.model': 'claude-haiku-4-5-20260301' };
  const markers = detectChangeMarkers([...many(5, HEALTHY), ...many(5, rerouted)]);
  assert.equal(markers.length, 1);
  assert.equal(markers[0].field, 'served_model');
  assert.equal(markers[0].origin, 'provider');
});

test('a service-tier change is flagged on a single call', () => {
  const batch = { ...HEALTHY, 'served.service_tier': 'batch' };
  const markers = detectChangeMarkers([...many(5, HEALTHY), ...many(1, batch)]);
  assert.deepEqual(markers.map((m) => m.field), ['service_tier']);
});

test('switching the requested model is your change, not a provider one', () => {
  const sonnet = {
    ...HEALTHY,
    'config.model': 'claude-sonnet-4-6',
    'served.model': 'claude-sonnet-4-6-20260101',
  };
  const markers = detectChangeMarkers([...many(5, HEALTHY), ...many(5, sonnet)]);
  assert.deepEqual(markers.map((m) => [m.field, m.origin]), [['model', 'yours']]);
});

test('older spans without config.* still mark a system_prompt_mode change', () => {
  const old = (mode: string) => ({ model: 'claude-haiku-4-5', system_prompt_mode: mode });
  const markers = detectChangeMarkers([...many(5, old('healthy')), ...many(5, old('nerfed'))]);
  assert.equal(markers.length, 1);
  assert.equal(markers[0].field, 'prompt');
  assert.equal(markers[0].from, 'healthy');
  assert.equal(markers[0].to, 'nerfed');
});

test('a span missing a field neither marks nor resets it', () => {
  const bare = { 'config.model': 'claude-haiku-4-5' };
  const markers = detectChangeMarkers([...many(3, HEALTHY), ...many(3, bare), ...many(3, HEALTHY)]);
  assert.deepEqual(markers, []);
});

test('hasConfigFingerprint tells new spans from old ones', () => {
  assert.equal(hasConfigFingerprint(many(2, HEALTHY)), true);
  assert.equal(hasConfigFingerprint(many(2, { model: 'm', system_prompt_mode: 'healthy' })), false);
});

// ---- before / after ------------------------------------------------------------

test('compareAroundMarker reads each drift factor either side of the change', () => {
  const spans = [
    ...many(10, HEALTHY, { out: 200, turns: 1, judge: 0.9 }),
    ...many(10, NERFED, { out: 280, turns: 2, judge: 0.7 }),
  ];
  const [marker] = detectChangeMarkers(spans);
  const shifts = compareAroundMarker(spans, marker, BASE);
  const by = Object.fromEntries(shifts.map((s) => [s.metric, s]));
  assert.equal(by.output_tokens.before, 200);
  assert.equal(by.output_tokens.after, 280);
  assert.equal(by.output_tokens.sigmas, 4); // +80 over σ=20
  assert.equal(by.turn_count.delta, 1);
  assert.ok(Math.abs(by.judge_score.delta - -20) < 1e-9);
  assert.equal(by.latency_ms.delta, 0);
});

test('compareAroundMarker stops at the next change', () => {
  const third = { ...NERFED, 'config.tools_hash': 'uuuuuuuuuu' };
  const spans = [
    ...many(10, HEALTHY, { out: 200 }),
    ...many(4, NERFED, { out: 300 }),
    ...many(10, third, { out: 500 }),
  ];
  const markers = detectChangeMarkers(spans);
  assert.equal(markers.length, 2);
  const shifts = compareAroundMarker(spans, markers[0], BASE, { until: markers[1].t });
  const out = shifts.find((s) => s.metric === 'output_tokens')!;
  assert.equal(out.after, 300);
  assert.equal(out.n_after, 4);
});

test('compareAroundMarker leaves out factors with too few samples on a side', () => {
  const spans = [...many(10, HEALTHY), ...many(2, NERFED)];
  const [marker] = detectChangeMarkers(spans);
  assert.deepEqual(compareAroundMarker(spans, marker, BASE), []);
});

test('describeShift reads in σ with a baseline, in % without', () => {
  assert.equal(
    describeShift({ metric: 'turn_count', before: 1, after: 2.2, delta: 1.2, sigmas: 4, n_before: 10, n_after: 10 }),
    'turns +1.2 (+4.0σ)',
  );
  assert.equal(
    describeShift({ metric: 'output_tokens', before: 200, after: 150, delta: -50, sigmas: null, n_before: 10, n_after: 10 }),
    'output tokens -50 (-25%)',
  );
});

// ---- out of band ---------------------------------------------------------------

test('outOfBandFactors uses the recent mean, not single samples', () => {
  const spans = [...many(9, HEALTHY), ...many(1, HEALTHY, { out: 2000 })];
  // One huge call pulls the 10-call mean to 380: +9σ, so it does count…
  assert.ok(outOfBandFactors(spans, BASE).some((o) => o.metric === 'output_tokens'));
  // …but a mild one (mean 230, +1.5σ) does not.
  const mild = [...many(9, HEALTHY), ...many(1, HEALTHY, { out: 500 })];
  assert.ok(!outOfBandFactors(mild, BASE).some((o) => o.metric === 'output_tokens'));
});

test('latency uses the wider k=3 band', () => {
  const spans = many(10, HEALTHY, { lat: 1250 }); // +2.5σ
  assert.ok(!outOfBandFactors(spans, BASE).some((o) => o.metric === 'latency_ms'));
  const worse = many(10, HEALTHY, { lat: 1350 }); // +3.5σ
  assert.ok(outOfBandFactors(worse, BASE).some((o) => o.metric === 'latency_ms'));
});

// ---- advisor notes -------------------------------------------------------------

test('your change that moved the fingerprint gets a change-impact note', () => {
  const spans = [
    ...many(10, HEALTHY, { out: 200, turns: 1 }),
    ...many(10, NERFED, { out: 280, turns: 2 }),
  ];
  const notes = changeNotes(spans, BASE);
  const impact = notes.find((n) => n.kind === 'change_impact');
  assert.ok(impact);
  assert.equal(impact!.severity, 'warn');
  assert.match(impact!.title, /System prompt changed: healthy \(aaaaaaaaaa\) → nerfed \(bbbbbbbbbb\)/);
  assert.match(impact!.body, /output tokens \+80 \(\+4\.0σ\)/);
  assert.match(impact!.body, /turns \+1 /);
  assert.match(impact!.body, /isn't silent drift/);
  // The drift follows a marked change, so it is not reported as silent.
  assert.ok(!notes.some((n) => n.metric_name === 'silent_drift'));
});

test('a change that moved nothing says so', () => {
  const spans = [...many(10, HEALTHY), ...many(10, NERFED)];
  const impact = changeNotes(spans, BASE).find((n) => n.kind === 'change_impact')!;
  assert.equal(impact.severity, 'info');
  assert.match(impact.body, /Behaviour-neutral so far/);
});

test('a change too new to measure waits for more calls', () => {
  const spans = [...many(10, HEALTHY), ...many(1, NERFED)];
  const impact = changeNotes(spans, BASE).find((n) => n.kind === 'change_impact')!;
  assert.match(impact.body, /Not enough calls on both sides yet/);
});

test('a provider re-route gets its own warning', () => {
  const rerouted = { ...HEALTHY, 'served.model': 'claude-haiku-4-5-20260301' };
  const spans = [...many(10, HEALTHY), ...many(10, rerouted, { out: 260 })];
  const notes = changeNotes(spans, BASE);
  const n = notes.find((x) => x.metric_name === 'change.served_model');
  assert.ok(n);
  assert.equal(n!.kind, 'drift_signature');
  assert.match(n!.body, /no change in what you requested/);
  assert.match(n!.body, /output tokens \+60 \(\+3\.0σ\)/);
  assert.ok(!notes.some((x) => x.kind === 'change_impact'));
});

test('two factors out of band with no change marked is silent drift', () => {
  const spans = [...many(10, HEALTHY), ...many(10, HEALTHY, { out: 300, turns: 2 })];
  const notes = changeNotes(spans, BASE);
  const silent = notes.find((n) => n.metric_name === 'silent_drift');
  assert.ok(silent);
  assert.equal(silent!.severity, 'warn');
  assert.match(silent!.body, /2 drift factors are out of band/);
  assert.match(silent!.body, /unchanged in this window/);
  assert.match(silent!.body, /Don't reseed the baselines/);
});

test('one factor out of band is not enough for silent drift', () => {
  const spans = many(10, HEALTHY, { out: 300 });
  assert.ok(!changeNotes(spans, BASE).some((n) => n.metric_name === 'silent_drift'));
});

test('silent drift without a fingerprint says it cannot rule out your change', () => {
  const old = { model: 'claude-haiku-4-5', system_prompt_mode: 'healthy' };
  const spans = many(10, old, { out: 300, turns: 2 });
  const silent = changeNotes(spans, BASE).find((n) => n.metric_name === 'silent_drift')!;
  assert.match(silent.body, /can't rule out a change on your side/);
});

// ---- fingerprint ---------------------------------------------------------------

test('shortHash is stable, short, and ignores key order', () => {
  assert.equal(shortHash('hello').length, 10);
  assert.equal(shortHash('hello'), shortHash('hello'));
  assert.notEqual(shortHash('hello'), shortHash('hello!'));
  assert.equal(shortHash({ a: 1, b: [1, { c: 2, d: 3 }] }), shortHash({ b: [1, { d: 3, c: 2 }], a: 1 }));
  assert.notEqual(shortHash([1, 2]), shortHash([2, 1]));
});
