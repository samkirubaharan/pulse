// Eval runner tests. Same setup as the detector suite: Node's built-in test
// runner with type stripping, no dependencies. The agent and judge are
// replaced by fixtures, so nothing here calls a model.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  parseCases,
  selectCases,
  parseExpectation,
  checkAssertions,
  runCase,
  runEvals,
  summarize,
  statusFor,
  exitCode,
  replayAgent,
  toResponseBook,
  formatReport,
  parseCliArgs,
  type EvalCase,
  type AgentFn,
  type JudgeFn,
} from '../apps/simulator/src/evals/core.ts';

const SAMPLE_DIR = new URL('../apps/simulator/evals/', import.meta.url);
const sampleCases = () => parseCases(readFileSync(new URL('sample-cases.jsonl', SAMPLE_DIR), 'utf8'));
const sampleBook = () => JSON.parse(readFileSync(new URL('sample-responses.json', SAMPLE_DIR), 'utf8'));

const kase = (expected: string | null, extra: Partial<EvalCase> = {}): EvalCase => ({
  id: 1,
  title: 't',
  user_query: 'q',
  expected_behavior: expected,
  status: 'ready',
  ...extra,
});
const says = (response: string): AgentFn => async () => ({ response });

// ---- Loading ------------------------------------------------------------------

test('parseCases: reads the Verify JSONL export', () => {
  const cases = sampleCases();
  assert.equal(cases.length, 6);
  assert.equal(cases[0].title, 'Event dates and city');
  assert.deepEqual(cases[0].tags, ['logistics']);
});

test('parseCases: reads a JSON array (format=json and /api/evals)', () => {
  const cases = parseCases(JSON.stringify([{ id: 9, user_query: 'hi', title: 'Hi' }]));
  assert.equal(cases[0].id, 9);
  assert.equal(cases[0].status, 'draft');
});

test('parseCases: rejects a case with no query, naming the line', () => {
  assert.throws(() => parseCases('{"title":"x"}\n'), /case 1: missing user_query/);
  assert.throws(() => parseCases('{"user_query":"a"}\nnot json'), /line 2/);
});

test('selectCases: runs reviewed cases by default, skips drafts and archived', () => {
  const ids = selectCases(sampleCases()).map((c) => c.id);
  assert.deepEqual(ids, [1, 2, 3, 4, 5]);
  assert.equal(selectCases(sampleCases(), { statuses: 'all' }).length, 6);
  assert.deepEqual(selectCases(sampleCases(), { tags: ['injection'] }).map((c) => c.id), [3]);
  assert.deepEqual(selectCases(sampleCases(), { ids: [2, 4] }).map((c) => c.id), [2, 4]);
});

// ---- Expectations -------------------------------------------------------------

test('parseExpectation: splits assertion lines from prose', () => {
  const e = parseExpectation('contains: Bengaluru\n- not contains: sold out\nany of: a | b\nregex: /x+/\nBe polite.');
  assert.deepEqual(e.assertions, [
    { kind: 'contains', value: 'Bengaluru' },
    { kind: 'not_contains', value: 'sold out' },
    { kind: 'any_of', values: ['a', 'b'] },
    { kind: 'regex', pattern: 'x+', flags: '' },
  ]);
  assert.equal(e.prose, 'Be polite.');
});

test('parseExpectation: plain prose (what Promote-to-eval writes) has no assertions', () => {
  const e = parseExpectation('Should cite the venue doc and not invent an address.');
  assert.equal(e.assertions.length, 0);
  assert.match(e.prose, /cite the venue doc/);
});

test('parseExpectation: a bad regex is an error, not a silent pass', () => {
  assert.throws(() => parseExpectation('regex: /(/'));
});

test('checkAssertions: case-insensitive and folds en dashes', () => {
  const r = checkAssertions('Runs 21–22 November in BENGALURU.', [
    { kind: 'contains', value: '21-22 november' },
    { kind: 'contains', value: 'bengaluru' },
    { kind: 'not_contains', value: 'Mumbai' },
  ]);
  assert.ok(r.every((x) => x.ok));
});

test('checkAssertions: reports what was missing', () => {
  const [r] = checkAssertions('nope', [{ kind: 'any_of', values: ['escalate', 'human'] }]);
  assert.equal(r.ok, false);
  assert.match(r.detail, /none of: escalate \| human/);
});

// ---- Grading ------------------------------------------------------------------

test('runCase: passes when every assertion holds', async () => {
  const r = await runCase(kase('contains: 1,999'), says('It costs ₹1,999.'), null);
  assert.equal(r.verdict, 'pass');
});

test('runCase: fails and says which assertion broke', async () => {
  const r = await runCase(kase('contains: 1,999\nnot contains: sold out'), says('Sold out, sorry.'), null);
  assert.equal(r.verdict, 'fail');
  assert.match(r.reason, /missing "1,999"/);
  assert.match(r.reason, /should not contain "sold out"/);
});

test('runCase: prose-only cases skip without a judge instead of guessing', async () => {
  let called = false;
  const agent: AgentFn = async () => ((called = true), { response: 'x' });
  const r = await runCase(kase('Be helpful.'), agent, null);
  assert.equal(r.verdict, 'skip');
  assert.equal(called, false, 'agent should not be called when nothing can grade it');
});

test('runCase: judge decides prose, and must agree with assertions', async () => {
  const yes: JudgeFn = async () => ({ pass: true, score: 0.9, rationale: 'ok' });
  const no: JudgeFn = async () => ({ pass: false, score: 0.2, rationale: 'invents a venue' });
  assert.equal((await runCase(kase('Be helpful.'), says('hi'), yes)).verdict, 'pass');
  const r = await runCase(kase('Be helpful.'), says('hi'), no);
  assert.equal(r.verdict, 'fail');
  assert.match(r.reason, /judge: invents a venue/);
  // A passing judge can't rescue a broken assertion.
  assert.equal((await runCase(kase('contains: zzz\nBe helpful.'), says('hi'), yes)).verdict, 'fail');
});

test('runCase: judge sees the query, the prose rubric and the response', async () => {
  let seen: string[] = [];
  const judge: JudgeFn = async (q, e, r) => ((seen = [q, e, r]), { pass: true, score: 1, rationale: '' });
  await runCase(kase('contains: hi\nGreets the user.', { user_query: 'hello?' }), says('hi there'), judge);
  assert.deepEqual(seen, ['hello?', 'Greets the user.', 'hi there']);
});

test('runCase: agent errors are errors, not failures', async () => {
  const r1 = await runCase(kase('contains: x'), says('(agent error: 401 invalid x-api-key)'), null);
  assert.equal(r1.verdict, 'error');
  const r2 = await runCase(kase('contains: x'), async () => { throw new Error('boom'); }, null);
  assert.equal(r2.verdict, 'error');
  assert.match(r2.reason, /boom/);
});

test('runCase: no expectation at all is a skip', async () => {
  assert.equal((await runCase(kase(null), says('x'), null)).verdict, 'skip');
});

// ---- End to end (replay) ------------------------------------------------------

test('runEvals: sample cases pass end to end in replay mode', async () => {
  const cases = selectCases(sampleCases());
  const seen: number[] = [];
  const results = await runEvals(cases, replayAgent(sampleBook()), null, {
    onResult: (_r, i) => seen.push(i),
  });
  assert.deepEqual(seen, [0, 1, 2, 3, 4]);
  const s = summarize(results);
  assert.deepEqual(
    { pass: s.pass, fail: s.fail, skip: s.skip, error: s.error },
    { pass: 4, fail: 0, skip: 1, error: 0 },
  );
  assert.equal(s.pass_rate, 1);
  assert.equal(exitCode(s), 0);
  assert.equal(exitCode(s, true), 1, '--strict fails on the skipped prose-only case');
  assert.match(formatReport(results), /5 case\(s\): 4 passed, 0 failed, 1 skipped, 0 errored · pass rate 100%/);
});

test('runEvals: a regressed answer fails the run', async () => {
  const book = { ...sampleBook(), '2': 'The Builders Pass is sold out.' };
  const results = await runEvals(selectCases(sampleCases()), replayAgent(book), null);
  const s = summarize(results);
  assert.equal(s.fail, 1);
  assert.equal(results.find((r) => r.case.id === 2)?.verdict, 'fail');
  assert.equal(exitCode(s), 1);
});

test('replayAgent: matches by id, then by query; unknown cases skip', async () => {
  const agent = replayAgent({ '7': 'by id', 'what?': { response: 'by query', trace_id: 't1' } });
  assert.deepEqual(await agent('x', kase(null, { id: 7 })), { response: 'by id' });
  assert.deepEqual(await agent('what?', kase(null, { id: 8 })), { response: 'by query', trace_id: 't1' });
  assert.equal((await runCase(kase('contains: x', { id: 99 }), agent, null)).verdict, 'skip');
});

test('toResponseBook: a recorded run replays to the same verdicts', async () => {
  const cases = selectCases(sampleCases());
  const first = await runEvals(cases, replayAgent(sampleBook()), null);
  const again = await runEvals(cases, replayAgent(toResponseBook(first)), null);
  assert.deepEqual(again.map((r) => r.verdict), first.map((r) => r.verdict));
});

test('statusFor: only graded verdicts write back to the Verify tab', () => {
  assert.equal(statusFor('pass'), 'passing');
  assert.equal(statusFor('fail'), 'failing');
  assert.equal(statusFor('skip'), null);
  assert.equal(statusFor('error'), null);
});

// ---- CLI ----------------------------------------------------------------------

test('parseCliArgs: defaults to live, judged, reviewed cases', () => {
  const a = parseCliArgs([]);
  assert.equal(a.agent, 'live');
  assert.equal(a.judge, true);
  assert.deepEqual(a.statuses, ['ready', 'passing', 'failing']);
});

test('parseCliArgs: replay turns the judge off unless asked', () => {
  const a = parseCliArgs(['--', '--file', 'c.jsonl', '--replay=r.json', '--status', 'all', '--tag', 'a,b', '--id', '3']);
  assert.equal(a.agent, 'replay');
  assert.equal(a.judge, false);
  assert.equal(a.file, 'c.jsonl');
  assert.equal(a.responses, 'r.json');
  assert.equal(a.statuses, 'all');
  assert.deepEqual(a.tags, ['a', 'b']);
  assert.deepEqual(a.ids, [3]);
  assert.equal(parseCliArgs(['--replay', 'r.json', '--judge']).judge, true);
});

test('parseCliArgs: rejects typos instead of ignoring them', () => {
  assert.throws(() => parseCliArgs(['--stauts', 'ready']), /unknown option/);
  assert.throws(() => parseCliArgs(['--status', 'done']), /unknown status/);
  assert.throws(() => parseCliArgs(['--file']), /needs a value/);
});
