// Baselines store — persisted as JSON at BASELINES_PATH.
//
// Each metric has {mean, stddev, n}; we expose load/save helpers plus a
// seedFromRecentSpans() that recomputes from DuckDB.
import fs from 'node:fs';
import path from 'node:path';
import type { Baselines, ReseedEntry } from './types';
import { recentSpans } from './db';
import { DEFAULT_METRICS, emptyBaselines, seedFromSpans, type SeedResult } from './seed.ts';

function baselinesPath(): string {
  return process.env.BASELINES_PATH ?? './data/baselines.json';
}

export function loadBaselines(): Baselines {
  const p = baselinesPath();
  try {
    const raw = fs.readFileSync(p, 'utf8');
    const parsed = JSON.parse(raw) as Baselines;
    // Fill in any missing metrics so downstream can .mean/.stddev without undefined.
    for (const m of DEFAULT_METRICS) {
      if (!parsed[m]) parsed[m] = { mean: 0, stddev: 1, n: 0 };
    }
    return parsed;
  } catch {
    const b = emptyBaselines();
    saveBaselines(b);
    return b;
  }
}

export function saveBaselines(b: Baselines): void {
  const p = baselinesPath();
  const dir = path.dirname(p);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(p, JSON.stringify(b, null, 2));
}

export async function seedFromRecentSpans(n = 50): Promise<Baselines> {
  // Looks at up to the last ~60 minutes but only keeps the most recent n
  // samples per metric. Also seeds the tool mix the behavioural-shift check
  // compares against.
  const spans = await recentSpans(60);
  const { baselines } = seedFromSpans(spans, { n });
  saveBaselines(baselines);
  return baselines;
}

// ---- Reseed after a change -----------------------------------------------------
// After a change of your own (a new prompt, model, KB or tool set), the old
// bands describe the old agent: every chart stays red and the alerts keep
// firing on a change you meant to make. Reseeding resets the bands from the
// spans after the change, and the history records when and why, so the reset
// itself is never silent.

function historyPath(): string {
  return process.env.BASELINES_HISTORY_PATH ?? path.join(path.dirname(baselinesPath()), 'baselines-history.json');
}

export function loadReseedHistory(): ReseedEntry[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(historyPath(), 'utf8'));
    return Array.isArray(parsed) ? (parsed as ReseedEntry[]) : [];
  } catch {
    return [];
  }
}

function appendReseedHistory(e: ReseedEntry): void {
  const p = historyPath();
  const dir = path.dirname(p);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const all = [...loadReseedHistory(), e].slice(-200);
  fs.writeFileSync(p, JSON.stringify(all, null, 2));
}

export class ReseedError extends Error {}

/**
 * Reseed the bands from spans at or after `since`. Metrics with fewer than 10
 * samples since then keep their current band. Refuses when there are fewer
 * than 10 llm_calls since the change, because a band from a handful of calls
 * would be noise.
 */
export async function reseedSince(opts: {
  since: string;
  reason: string;
  marker?: ReseedEntry['marker'];
  now?: Date;
}): Promise<ReseedEntry & { result: SeedResult }> {
  const now = opts.now ?? new Date();
  const sinceMs = Date.parse(opts.since);
  if (!Number.isFinite(sinceMs)) throw new ReseedError('since is not a valid time');
  if (sinceMs > now.getTime()) throw new ReseedError('since is in the future');
  const minutes = Math.min(7 * 1440, Math.ceil((now.getTime() - sinceMs) / 60_000) + 1);
  const spans = (await recentSpans(minutes)).filter((s) => s.start_ts >= opts.since);
  const calls = spans.filter((s) => s.kind === 'llm_call').length;
  if (calls < 10) {
    throw new ReseedError(
      `Only ${calls} calls since this change; reseed needs at least 10 so the new band isn't noise.`,
    );
  }
  const result = seedFromSpans(spans, { n: 200, previous: loadBaselines() });
  saveBaselines(result.baselines);
  const entry: ReseedEntry = {
    at: now.toISOString(),
    since: opts.since,
    reason: opts.reason.slice(0, 300),
    marker: opts.marker ?? null,
    updated: result.updated,
    kept: result.kept,
    samples: result.samples,
  };
  appendReseedHistory(entry);
  return { ...entry, result };
}
