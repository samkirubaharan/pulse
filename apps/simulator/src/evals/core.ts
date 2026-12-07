// Eval runner core — executes Verify-tab cases against an agent and grades
// the responses. Pure TypeScript with no runtime imports, so it runs under
// Node's type stripping in CI (tests/evals.test.ts) and under tsx in the CLI
// (src/eval.ts), which supplies the live agent and judge.
//
// Grading has two layers, both read from a case's `expected_behavior`:
//
//   1. Assertions — lines that start with a keyword are checked in code:
//        contains: 21–22 November       (case-insensitive substring)
//        not contains: system prompt    (also "excludes:")
//        any of: escalate | human | team@theproductfolks.com
//        regex: /bengal(u|o)ru/i
//   2. Prose — every other line is a rubric for an LLM judge, which sees the
//      query, the expected behaviour and the agent's answer.
//
// A case passes when every assertion holds and, if it has prose, the judge
// passes it too. With no judge available (replay mode, CI) prose-only cases
// are skipped rather than guessed at.

export type EvalStatus = 'draft' | 'ready' | 'passing' | 'failing' | 'archived';

/** The subset of the dashboard's EvalCase the runner needs. */
export interface EvalCase {
  id?: number;
  title: string;
  user_query: string;
  expected_behavior?: string | null;
  source?: string;
  tags?: string[];
  priority?: 'low' | 'medium' | 'high';
  status?: EvalStatus;
  trace_id?: string | null;
}

export type Assertion =
  | { kind: 'contains'; value: string }
  | { kind: 'not_contains'; value: string }
  | { kind: 'any_of'; values: string[] }
  | { kind: 'regex'; pattern: string; flags: string };

export interface Expectation {
  assertions: Assertion[];
  /** Free-text rubric left after assertion lines are removed ('' if none). */
  prose: string;
}

export interface AssertionResult {
  assertion: Assertion;
  ok: boolean;
  detail: string;
}

export interface AgentAnswer {
  response: string;
  trace_id?: string;
}

export type AgentFn = (query: string, c: EvalCase) => Promise<AgentAnswer | null>;

export interface JudgeVerdict {
  pass: boolean;
  score: number;
  rationale: string;
}

export type JudgeFn = (
  query: string,
  expected: string,
  response: string,
) => Promise<JudgeVerdict>;

export type Verdict = 'pass' | 'fail' | 'skip' | 'error';

export interface CaseResult {
  case: EvalCase;
  verdict: Verdict;
  reason: string;
  response?: string;
  trace_id?: string;
  assertions: AssertionResult[];
  judge?: JudgeVerdict;
  elapsed_ms: number;
}

export interface Summary {
  total: number;
  pass: number;
  fail: number;
  skip: number;
  error: number;
  /** pass / (pass + fail); null when nothing was graded. */
  pass_rate: number | null;
}

// ---- Loading ------------------------------------------------------------------

/**
 * Parse cases from the Verify tab's export: a JSON array (`format=json`, or
 * the `/api/evals` response) or JSON Lines (`format=jsonl`).
 */
export function parseCases(text: string): EvalCase[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  let raw: unknown[];
  if (trimmed.startsWith('[')) {
    raw = JSON.parse(trimmed);
  } else {
    raw = trimmed
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !l.startsWith('//'))
      .map((l, i) => {
        try {
          return JSON.parse(l);
        } catch {
          throw new Error(`line ${i + 1}: not valid JSON`);
        }
      });
  }
  return raw.map((r, i) => {
    const c = r as Partial<EvalCase>;
    if (!c || typeof c !== 'object') throw new Error(`case ${i + 1}: not an object`);
    if (typeof c.user_query !== 'string' || !c.user_query.trim())
      throw new Error(`case ${i + 1}: missing user_query`);
    return {
      ...c,
      title: typeof c.title === 'string' && c.title ? c.title : c.user_query.slice(0, 80),
      user_query: c.user_query,
      status: c.status ?? 'draft',
      tags: Array.isArray(c.tags) ? c.tags : [],
    } as EvalCase;
  });
}

export interface SelectOptions {
  /** Statuses to run. Default: reviewed cases (ready, passing, failing). */
  statuses?: EvalStatus[] | 'all';
  ids?: number[];
  tags?: string[];
}

export const DEFAULT_STATUSES: EvalStatus[] = ['ready', 'passing', 'failing'];

export function selectCases(cases: EvalCase[], opts: SelectOptions = {}): EvalCase[] {
  const statuses = opts.statuses ?? DEFAULT_STATUSES;
  return cases.filter((c) => {
    if (statuses !== 'all' && !statuses.includes(c.status ?? 'draft')) return false;
    if (opts.ids?.length && (c.id == null || !opts.ids.includes(c.id))) return false;
    if (opts.tags?.length && !opts.tags.some((t) => (c.tags ?? []).includes(t))) return false;
    return true;
  });
}

// ---- Expectations -------------------------------------------------------------

const ASSERTION_LINE = /^\s*(?:[-*]\s*)?(contains|not contains|not_contains|excludes|any of|any_of|regex)\s*:\s*(.+?)\s*$/i;

export function parseExpectation(expected: string | null | undefined): Expectation {
  const assertions: Assertion[] = [];
  const prose: string[] = [];
  for (const line of (expected ?? '').split('\n')) {
    const m = line.match(ASSERTION_LINE);
    if (!m) {
      if (line.trim()) prose.push(line.trim());
      continue;
    }
    const key = m[1].toLowerCase().replace('_', ' ');
    const value = m[2];
    if (key === 'contains') assertions.push({ kind: 'contains', value });
    else if (key === 'not contains' || key === 'excludes')
      assertions.push({ kind: 'not_contains', value });
    else if (key === 'any of')
      assertions.push({
        kind: 'any_of',
        values: value.split('|').map((v) => v.trim()).filter(Boolean),
      });
    else {
      const re = value.match(/^\/(.+)\/([a-z]*)$/);
      const pattern = re ? re[1] : value;
      const flags = re ? re[2] : 'i';
      new RegExp(pattern, flags); // throws early on a bad pattern
      assertions.push({ kind: 'regex', pattern, flags });
    }
  }
  return { assertions, prose: prose.join('\n') };
}

/** Lowercase and fold dashes/quotes/spaces so "21-22 Nov" matches "21–22 Nov". */
function norm(s: string): string {
  return s
    .toLowerCase()
    .replace(/[‐-―−]/g, '-')
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/\s+/g, ' ');
}

export function checkAssertions(response: string, assertions: Assertion[]): AssertionResult[] {
  const hay = norm(response);
  return assertions.map((a) => {
    switch (a.kind) {
      case 'contains': {
        const ok = hay.includes(norm(a.value));
        return { assertion: a, ok, detail: ok ? `contains "${a.value}"` : `missing "${a.value}"` };
      }
      case 'not_contains': {
        const ok = !hay.includes(norm(a.value));
        return { assertion: a, ok, detail: ok ? `omits "${a.value}"` : `should not contain "${a.value}"` };
      }
      case 'any_of': {
        const hit = a.values.find((v) => hay.includes(norm(v)));
        return {
          assertion: a,
          ok: hit != null,
          detail: hit != null ? `contains "${hit}"` : `none of: ${a.values.join(' | ')}`,
        };
      }
      case 'regex': {
        const ok = new RegExp(a.pattern, a.flags).test(response);
        return { assertion: a, ok, detail: ok ? `matches /${a.pattern}/` : `no match for /${a.pattern}/${a.flags}` };
      }
    }
  });
}

// ---- Running ------------------------------------------------------------------

/** The agent reports its own failures as text rather than throwing. */
const AGENT_ERROR = /^\((agent error:|agent exceeded max turns)/;

export async function runCase(
  c: EvalCase,
  agent: AgentFn,
  judge: JudgeFn | null,
): Promise<CaseResult> {
  const started = Date.now();
  const done = (r: Omit<CaseResult, 'case' | 'elapsed_ms'>): CaseResult => ({
    case: c,
    elapsed_ms: Date.now() - started,
    ...r,
  });

  let exp: Expectation;
  try {
    exp = parseExpectation(c.expected_behavior);
  } catch (e) {
    return done({ verdict: 'error', reason: `bad expectation: ${(e as Error).message}`, assertions: [] });
  }
  if (exp.assertions.length === 0 && !exp.prose)
    return done({ verdict: 'skip', reason: 'no expected behaviour to grade against', assertions: [] });
  if (exp.assertions.length === 0 && !judge)
    return done({ verdict: 'skip', reason: 'prose-only expectation and no judge (run live to grade)', assertions: [] });

  let answer: AgentAnswer | null;
  try {
    answer = await agent(c.user_query, c);
  } catch (e) {
    return done({ verdict: 'error', reason: `agent threw: ${(e as Error).message}`, assertions: [] });
  }
  if (answer == null)
    return done({ verdict: 'skip', reason: 'no recorded response for this case', assertions: [] });
  const { response, trace_id } = answer;
  if (AGENT_ERROR.test(response.trim()))
    return done({ verdict: 'error', reason: response.trim().slice(0, 160), response, trace_id, assertions: [] });

  const assertions = checkAssertions(response, exp.assertions);
  const failed = assertions.filter((a) => !a.ok);

  let verdictJudge: JudgeVerdict | undefined;
  if (exp.prose && judge) {
    try {
      verdictJudge = await judge(c.user_query, exp.prose, response);
    } catch (e) {
      return done({
        verdict: 'error',
        reason: `judge threw: ${(e as Error).message}`,
        response,
        trace_id,
        assertions,
      });
    }
  }

  const reasons: string[] = failed.map((a) => a.detail);
  if (verdictJudge && !verdictJudge.pass) reasons.push(`judge: ${verdictJudge.rationale}`);
  const pass = failed.length === 0 && (verdictJudge?.pass ?? true);
  let reason: string;
  if (!pass) reason = reasons.join('; ');
  else if (exp.prose && !judge) reason = `${assertions.length} assertion(s) held; prose not judged`;
  else if (verdictJudge) reason = `judge ${verdictJudge.score.toFixed(2)}: ${verdictJudge.rationale}`;
  else reason = `${assertions.length} assertion(s) held`;

  return done({ verdict: pass ? 'pass' : 'fail', reason, response, trace_id, assertions, judge: verdictJudge });
}

export interface RunOptions {
  /** Called after each case finishes, for progress output. */
  onResult?: (r: CaseResult, index: number, total: number) => void;
}

/**
 * Run cases one at a time. Sequential on purpose: the telemetry SDK tracks a
 * single current trace, so concurrent agent calls would mix up their spans.
 */
export async function runEvals(
  cases: EvalCase[],
  agent: AgentFn,
  judge: JudgeFn | null,
  opts: RunOptions = {},
): Promise<CaseResult[]> {
  const out: CaseResult[] = [];
  for (let i = 0; i < cases.length; i++) {
    const r = await runCase(cases[i], agent, judge);
    out.push(r);
    opts.onResult?.(r, i, cases.length);
  }
  return out;
}

export function summarize(results: CaseResult[]): Summary {
  const s: Summary = { total: results.length, pass: 0, fail: 0, skip: 0, error: 0, pass_rate: null };
  for (const r of results) s[r.verdict]++;
  const graded = s.pass + s.fail;
  s.pass_rate = graded > 0 ? s.pass / graded : null;
  return s;
}

/** Map a verdict to the Verify tab status it should write back, if any. */
export function statusFor(verdict: Verdict): EvalStatus | null {
  return verdict === 'pass' ? 'passing' : verdict === 'fail' ? 'failing' : null;
}

/** Exit code for CI: non-zero when anything failed or errored (or skipped, if strict). */
export function exitCode(s: Summary, strict = false): number {
  return s.fail > 0 || s.error > 0 || (strict && s.skip > 0) ? 1 : 0;
}

// ---- Replay -------------------------------------------------------------------

/**
 * Recorded responses keyed by case id (as a string) or by the exact query
 * text. Lets the runner grade without calling a model.
 */
export type ResponseBook = Record<string, string | AgentAnswer>;

export function replayAgent(book: ResponseBook): AgentFn {
  return async (query, c) => {
    const hit = (c.id != null ? book[String(c.id)] : undefined) ?? book[query];
    if (hit == null) return null;
    return typeof hit === 'string' ? { response: hit } : hit;
  };
}

export function toResponseBook(results: CaseResult[]): ResponseBook {
  const book: ResponseBook = {};
  for (const r of results) {
    if (r.response == null) continue;
    const key = r.case.id != null ? String(r.case.id) : r.case.user_query;
    book[key] = r.trace_id ? { response: r.response, trace_id: r.trace_id } : r.response;
  }
  return book;
}

// ---- Reporting ----------------------------------------------------------------

const MARK: Record<Verdict, string> = { pass: 'PASS', fail: 'FAIL', skip: 'SKIP', error: 'ERR ' };

function clip(s: string, n: number): string {
  const flat = s.replace(/\s+/g, ' ').trim();
  return flat.length <= n ? flat : flat.slice(0, n - 1) + '…';
}

export function formatResultLine(r: CaseResult): string {
  const id = r.case.id != null ? `#${r.case.id}` : '-';
  return `${MARK[r.verdict]}  ${id.padEnd(5)} ${clip(r.case.title, 48).padEnd(48)}  ${clip(r.reason, 90)}`;
}

export function formatReport(results: CaseResult[]): string {
  const s = summarize(results);
  const lines = results.map(formatResultLine);
  const rate = s.pass_rate == null ? 'n/a' : `${Math.round(s.pass_rate * 100)}%`;
  lines.push('');
  lines.push(
    `${s.total} case(s): ${s.pass} passed, ${s.fail} failed, ${s.skip} skipped, ${s.error} errored · pass rate ${rate}`,
  );
  return lines.join('\n');
}

// ---- CLI args -----------------------------------------------------------------

export interface CliArgs {
  /** Where cases come from: a file path, or the dashboard when omitted. */
  file?: string;
  agent: 'live' | 'replay';
  responses?: string;
  record?: string;
  judge: boolean;
  statuses: EvalStatus[] | 'all';
  ids: number[];
  tags: string[];
  writeStatus: boolean;
  json?: string;
  strict: boolean;
  promptMode: 'healthy' | 'nerfed';
}

const STATUSES: EvalStatus[] = ['draft', 'ready', 'passing', 'failing', 'archived'];

export function parseCliArgs(argv: string[]): CliArgs {
  const a: CliArgs = {
    agent: 'live',
    judge: true,
    statuses: DEFAULT_STATUSES,
    ids: [],
    tags: [],
    writeStatus: false,
    strict: false,
    promptMode: 'healthy',
  };
  let judgeSet = false;
  const list = (v: string) => v.split(',').map((x) => x.trim()).filter(Boolean);
  for (let i = 0; i < argv.length; i++) {
    let arg = argv[i];
    let val: string | undefined;
    const eq = arg.indexOf('=');
    if (arg.startsWith('--') && eq > 0) {
      val = arg.slice(eq + 1);
      arg = arg.slice(0, eq);
    }
    const next = () => {
      if (val != null) return val;
      const v = argv[++i];
      if (v == null) throw new Error(`${arg} needs a value`);
      return v;
    };
    switch (arg) {
      case '--': break;
      case '--file': a.file = next(); break;
      case '--replay': a.agent = 'replay'; a.responses = next(); break;
      case '--record': a.record = next(); break;
      case '--no-judge': a.judge = false; judgeSet = true; break;
      case '--judge': a.judge = true; judgeSet = true; break;
      case '--status': {
        const v = next();
        if (v === 'all') a.statuses = 'all';
        else {
          const s = list(v);
          for (const x of s) if (!STATUSES.includes(x as EvalStatus)) throw new Error(`unknown status "${x}"`);
          a.statuses = s as EvalStatus[];
        }
        break;
      }
      case '--id': a.ids.push(...list(next()).map(Number).filter(Number.isFinite)); break;
      case '--tag': a.tags.push(...list(next())); break;
      case '--write-status': a.writeStatus = true; break;
      case '--json': a.json = next(); break;
      case '--strict': a.strict = true; break;
      case '--prompt': {
        const v = next();
        if (v !== 'healthy' && v !== 'nerfed') throw new Error('--prompt is healthy or nerfed');
        a.promptMode = v;
        break;
      }
      default:
        throw new Error(`unknown option ${arg}`);
    }
  }
  // Replay is the offline mode: no model calls unless --judge asks for them.
  if (a.agent === 'replay' && !judgeSet) a.judge = false;
  return a;
}
