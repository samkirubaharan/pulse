#!/usr/bin/env node
/**
 * Eval runner — executes Verify-tab cases against the Customer Support Agent
 * and reports pass/fail per case plus a summary.
 *
 * Usage (from the repo root):
 *   pnpm evals                                   # reviewed cases from the running dashboard, live
 *   pnpm evals -- --file evals.jsonl             # cases from a Verify export instead
 *   pnpm evals -- --status all --tag refund      # include drafts; filter by tag
 *   pnpm evals -- --write-status                 # write passing/failing back to the Verify tab
 *   pnpm evals -- --record responses.json        # keep the agent's answers for replay
 *   pnpm evals -- --file cases.jsonl --replay responses.json   # offline, no API key
 *
 * Live mode needs ANTHROPIC_API_KEY (the agent runs on AGENT_MODEL, the judge
 * on JUDGE_MODEL). Replay mode makes no model calls. Grading rules are in
 * src/evals/core.ts. Exits 1 when any case fails or errors.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import 'dotenv/config';

import {
  parseCases,
  selectCases,
  runEvals,
  summarize,
  formatReport,
  formatResultLine,
  statusFor,
  exitCode,
  replayAgent,
  toResponseBook,
  parseCliArgs,
  type AgentFn,
  type JudgeFn,
  type EvalCase,
  type CaseResult,
} from './evals/core';

// pnpm runs package scripts from the package's folder; resolve paths against
// the folder the command was typed in so `pnpm evals -- --file x` just works.
function userPath(p: string): string {
  return resolve(process.env.INIT_CWD ?? process.cwd(), p);
}

function dashboardUrl(): string {
  if (process.env.DASHBOARD_URL) return process.env.DASHBOARD_URL.replace(/\/$/, '');
  return `http://localhost:${process.env.DASHBOARD_PORT ?? '3000'}`;
}

// Against hosted Pulse, the site's ingest key lets the runner read and update
// that site's eval cases without a browser sign-in.
function authHeaders(): Record<string, string> {
  const key = process.env.PULSE_API_KEY;
  return key ? { Authorization: `Bearer ${key}` } : {};
}

async function loadCases(file: string | undefined): Promise<EvalCase[]> {
  if (file) return parseCases(readFileSync(userPath(file), 'utf8'));
  const url = `${dashboardUrl()}/api/evals`;
  let res: Response;
  try {
    res = await fetch(url, { cache: 'no-store', headers: authHeaders() } as RequestInit);
  } catch (e) {
    throw new Error(
      `couldn't reach the dashboard at ${url} (${(e as Error).message}). ` +
        `Start it with \`pnpm dev\`, or pass --file with a Verify export.`,
    );
  }
  if (!res.ok) throw new Error(`GET ${url} → ${res.status}`);
  return parseCases(await res.text());
}

async function writeBack(results: CaseResult[]): Promise<number> {
  let written = 0;
  for (const r of results) {
    const status = statusFor(r.verdict);
    if (status == null || r.case.id == null || r.case.status === status) continue;
    const url = `${dashboardUrl()}/api/evals/${r.case.id}`;
    const res = await fetch(url, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', ...authHeaders() },
      body: JSON.stringify({ status }),
    });
    if (res.ok) written++;
    else console.warn(`  could not update case #${r.case.id}: ${res.status}`);
  }
  return written;
}

async function main(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2));

  const all = await loadCases(args.file);
  const cases = selectCases(all, { statuses: args.statuses, ids: args.ids, tags: args.tags });
  const statusLabel = args.statuses === 'all' ? 'all statuses' : args.statuses.join('/');
  console.log(`Pulse evals · ${cases.length} of ${all.length} case(s) selected (${statusLabel}) · agent=${args.agent}${args.judge ? ' · judge on' : ''}`);
  if (cases.length === 0) {
    console.log('Nothing to run. Mark cases "ready" on the Verify tab, or pass --status all.');
    return;
  }

  let agent: AgentFn;
  let judge: JudgeFn | null = null;
  if (args.agent === 'replay') {
    agent = replayAgent(JSON.parse(readFileSync(userPath(args.responses!), 'utf8')));
  } else {
    if (!process.env.ANTHROPIC_API_KEY) {
      throw new Error('live mode needs ANTHROPIC_API_KEY (see .env.example), or use --replay');
    }
    // Loaded only in live mode so replay runs need neither the SDK nor a key.
    const { handleQuery } = await import('@pulse/agent');
    agent = async (q) => handleQuery(q, { systemPromptMode: args.promptMode });
  }
  if (args.judge) {
    if (!process.env.ANTHROPIC_API_KEY) throw new Error('--judge needs ANTHROPIC_API_KEY');
    const { judgeCase } = await import('@pulse/agent');
    judge = judgeCase;
  }

  console.log('');
  const results = await runEvals(cases, agent, judge, {
    onResult: (r) => console.log(formatResultLine(r)),
  });

  if (args.agent === 'live') {
    // Flush any spans still queued (e.g. the agent's background grounding judge)
    // so eval traffic shows up on Observe/Debug like any other trace.
    const { flushSpans } = await import('@pulse/telemetry');
    await flushSpans();
  }

  const summary = summarize(results);
  const report = formatReport(results).split('\n');
  console.log('');
  console.log(report[report.length - 1]);

  if (args.record) {
    writeFileSync(userPath(args.record), JSON.stringify(toResponseBook(results), null, 2) + '\n');
    console.log(`Recorded ${Object.keys(toResponseBook(results)).length} response(s) to ${args.record}`);
  }
  if (args.json) {
    writeFileSync(userPath(args.json), JSON.stringify({ summary, results }, null, 2) + '\n');
    console.log(`Wrote results to ${args.json}`);
  }
  if (args.writeStatus) {
    const n = await writeBack(results);
    console.log(`Updated ${n} case status(es) on the Verify tab`);
  }

  process.exitCode = exitCode(summary, args.strict);
}

main().catch((err) => {
  console.error(`eval: ${(err as Error).message}`);
  process.exit(2);
});
