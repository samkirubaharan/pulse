// Daily digest tests. Node's built-in runner with type stripping, no
// dependencies:  pnpm test  (or  node --test tests/)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildDigest, digestAlerts } from '../apps/dashboard/lib/digest.ts';
import type { Alert, Baselines, Span } from '../apps/dashboard/lib/types.ts';

// ---- fixtures ----------------------------------------------------------------

let seq = 0;
function ts(i: number): string {
  return new Date(Date.UTC(2026, 0, 2, 0, 0, 0) + i * 1000).toISOString();
}
const FROM = ts(0);
const TO = ts(86_399);
const PREV_FROM = new Date(Date.UTC(2026, 0, 1)).toISOString();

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
const REROUTED = { ...HEALTHY, 'served.service_tier': 'batch' };

type M = {
  out?: number;
  lat?: number;
  turns?: number;
  query?: string;
  score?: number;
  offset?: number; // seconds from FROM; negative puts it in the day before
};

/** One trace: an llm_call, one tool call and, when asked, a retrieval span. */
function trace(config: Record<string, any>, m: M = {}): Span[] {
  const id = `t${seq}`;
  const base = (m.offset ?? 0) + seq;
  seq += 10;
  const spans: Span[] = [];
  if (m.query != null) {
    spans.push({
      trace_id: id,
      span_id: `${id}-ret`,
      parent_span_id: null,
      kind: 'retrieval',
      start_ts: ts(base),
      end_ts: ts(base),
      latency_ms: 20,
      attrs: {
        'user.query': m.query,
        'retrieval.hits': [{ doc_id: 'schedule.md', score: m.score ?? 0.8 }],
      },
    });
  }
  spans.push(
    {
      trace_id: id,
      span_id: `${id}-llm`,
      parent_span_id: null,
      kind: 'llm_call',
      start_ts: ts(base + 1),
      end_ts: ts(base + 1),
      latency_ms: m.lat ?? 1000,
      attrs: {
        ...config,
        output_tokens: m.out ?? 200,
        input_tokens: 1000,
        cache_read_tokens: 500,
        turns_this_trace: m.turns ?? 1,
      },
    },
    {
      trace_id: id,
      span_id: `${id}-tool`,
      parent_span_id: null,
      kind: 'tool_call',
      start_ts: ts(base + 2),
      end_ts: ts(base + 2),
      latency_ms: 10,
      attrs: { 'tool.name': 'search_schedule' },
    },
  );
  return spans;
}

function many(n: number, config: Record<string, any>, m: M = {}): Span[] {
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

const digest = (spans: Span[], extra: Partial<Parameters<typeof buildDigest>[0]> = {}) =>
  buildDigest({ spans, baselines: BASE, from: FROM, to: TO, ...extra });

// ---- verdicts ------------------------------------------------------------------

test('no traffic reads as a quiet day', () => {
  const d = digest([]);
  assert.equal(d.verdict, 'quiet');
  assert.equal(d.headline, 'No traffic in the last 24 hours.');
  assert.equal(d.day, '2026-01-02');
});

test('a steady day says so, with nothing to look at', () => {
  const d = digest(many(20, HEALTHY));
  assert.equal(d.verdict, 'steady');
  assert.match(d.headline, /^Steady day: 20 conversations/);
  assert.equal(d.look_at.length, 0);
  assert.ok(d.factors.filter((f) => f.status !== 'no_data').every((f) => f.status === 'steady'));
  assert.match(d.markdown, /No change to prompt, model, tools or knowledge base/);
});

test('your prompt change that moved behaviour leads the digest', () => {
  const spans = [...many(15, HEALTHY), ...many(15, NERFED, { out: 400, turns: 3 })];
  const d = digest(spans);
  assert.equal(d.verdict, 'your_change');
  assert.match(d.headline, /^You changed the system prompt at 00:0\d UTC, and behaviour moved/);
  assert.equal(d.changes.length, 1);
  assert.ok(d.changes[0].moved.some((x) => x.startsWith('output tokens +200')));
  assert.ok(d.changes[0].moved.some((x) => x.startsWith('turns +2')));
  assert.match(d.look_at[0], /reseed the baselines; if not, revert the change/);
});

test('your change that moved nothing is a steady day that mentions it', () => {
  const d = digest([...many(15, HEALTHY), ...many(15, NERFED)]);
  assert.equal(d.verdict, 'steady');
  assert.ok(d.summary.some((s) => /You changed the system prompt .* and behaviour held steady/.test(s)));
});

test('a change with too few calls after it says it is too early', () => {
  const d = digest([...many(15, HEALTHY), ...many(1, NERFED)]);
  assert.ok(d.changes[0].too_early);
  assert.ok(d.summary.some((s) => /too few calls since/.test(s)));
});

test('a provider change with nothing changed on your side', () => {
  const d = digest([...many(15, HEALTHY), ...many(15, REROUTED)]);
  assert.equal(d.verdict, 'provider_change');
  assert.match(d.headline, /^The provider changed the service tier at .* with no change on your side/);
  assert.ok(d.look_at.some((l) => /from standard to batch\. Don't reseed/.test(l)));
});

test('two factors out of range with no change is silent drift', () => {
  const d = digest(many(20, HEALTHY, { out: 400, lat: 2000 }));
  assert.equal(d.verdict, 'silent_drift');
  assert.equal(
    d.headline,
    'Silent drift: output tokens and latency left their normal range with nothing changed.',
  );
  assert.ok(d.look_at.some((l) => /Nothing on your side changed, so don't reseed/.test(l)));
  assert.ok(!d.summary.some((s) => /can't rule out/.test(s)));
});

test('silent drift without a fingerprint cannot rule out your side', () => {
  const d = digest(many(20, {}, { out: 400, lat: 2000 }));
  assert.equal(d.verdict, 'silent_drift');
  assert.ok(d.summary.some((s) => /can't rule out a change on your side/.test(s)));
});

test('one factor out of range is one thing to watch', () => {
  const d = digest(many(20, HEALTHY, { out: 400 }));
  assert.equal(d.verdict, 'watch');
  assert.match(d.headline, /^One thing to watch: output tokens above its normal range \(400, \+10σ\)\.$/);
});

test('a single slow call does not leave the band', () => {
  const spans = [...many(19, HEALTHY), ...many(1, HEALTHY, { lat: 3000 })];
  assert.equal(digest(spans).verdict, 'steady');
});

// ---- day before ------------------------------------------------------------------

test('a change in the first call of the day is compared with yesterday', () => {
  const prev = many(15, HEALTHY, { offset: -3600 });
  const today = many(15, NERFED, { out: 400 });
  const d = digest(today, { prevSpans: prev });
  assert.equal(d.verdict, 'your_change');
  assert.equal(d.changes.length, 1);
  // A change that happened yesterday isn't today's news.
  const d2 = digest(many(15, NERFED), { prevSpans: [...many(10, HEALTHY, { offset: -7200 }), ...many(10, NERFED, { offset: -3600 })] });
  assert.equal(d2.changes.length, 0);
});

test('traffic and factors compare with the day before', () => {
  const prev = many(10, HEALTHY, { offset: -3600, out: 100 });
  const d = digest(many(20, HEALTHY), { prevSpans: prev });
  assert.equal(d.traffic.prev_traces, 10);
  assert.match(d.summary[0], /^20 conversations and 20 model calls, \+100% on the day before\.$/);
  const out = d.factors.find((f) => f.metric === 'output_tokens')!;
  assert.equal(out.vs_prev, 1);
  void PREV_FROM;
});

// ---- alerts, flows, novel --------------------------------------------------------

test('alerts group by detector, worst first', () => {
  const alerts: Alert[] = [
    { detector: 'Chattiness', severity: 'warn', headline: 'a', created_at: ts(10) },
    { detector: 'Chattiness', severity: 'critical', headline: 'b', created_at: ts(20) },
    { detector: 'Backend Regression', severity: 'warn', headline: 'c', created_at: ts(30) },
    { detector: 'Chattiness', severity: 'warn', headline: 'latest', created_at: ts(40), trace_id: 'x' },
  ];
  const g = digestAlerts(alerts);
  assert.deepEqual(
    g.map((x) => [x.detector, x.count, x.worst, x.latest_headline]),
    [
      ['Chattiness', 3, 'critical', 'latest'],
      ['Backend Regression', 1, 'warn', 'c'],
    ],
  );
  const d = digest(many(20, HEALTHY), { alerts });
  assert.ok(d.look_at.some((l) => l === 'Review the critical alerts from Chattiness.'));
  assert.match(d.markdown, /## Alerts\n- Chattiness \(critical, 3 times\): latest/);
});

test('questions the knowledge base missed are listed, worst match first', () => {
  const spans = [
    ...many(10, HEALTHY, { query: 'when is the keynote', score: 0.9 }),
    ...trace(HEALTHY, { query: 'can I bring my dog', score: 0.3 }),
    ...trace(HEALTHY, { query: 'is there parking', score: 0.2 }),
  ];
  const d = digest(spans);
  assert.deepEqual(
    d.novel.map((n) => n.query),
    ['is there parking', 'can I bring my dog'],
  );
  assert.ok(d.look_at.some((l) => /^2 questions had no good match .*"is there parking"/.test(l)));
  const novelFlow = d.flows.find((f) => f.flow === 'novel');
  assert.equal(novelFlow?.count, 2);
  assert.equal(
    d.flows.reduce((a, f) => a + f.count, 0),
    d.traffic.traces,
  );
});

// ---- markdown -------------------------------------------------------------------

test('markdown carries the headline, look-at list and factor table', () => {
  const d = digest([...many(15, HEALTHY), ...many(15, NERFED, { out: 400, turns: 3 })]);
  assert.match(d.markdown, /^# Pulse digest, 2026-01-02\n\n\*\*You changed the system prompt/);
  assert.match(d.markdown, /## Look at\n1\. Check a few conversations/);
  assert.match(d.markdown, /\| Factor \| Day mean \| End of day \| vs normal \| vs day before \| Status \|/);
  assert.match(d.markdown, /\| output tokens \| 300 \| 400 \| \+10σ \| – \| out of range \|/);
  assert.match(d.markdown, /System prompt \(yours\): healthy \(aaaaaaaaaa\) → nerfed \(bbbbbbbbbb\)/);
});
