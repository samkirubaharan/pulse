// Writes the daily digest from what's in DuckDB. The cron calls it once a day;
// the Digest page can also ask for one on demand.
import { recentSpans, alertsSince, saveDigest } from './db';
import { loadBaselines } from './baselines';
import { buildDigest, type Digest } from './digest';

const DAY_MS = 24 * 60 * 60 * 1000;

/** The digest for the 24 hours ending `now`, compared with the 24 before. */
export async function composeDigest(now = new Date()): Promise<Digest> {
  const to = now.toISOString();
  const from = new Date(now.getTime() - DAY_MS).toISOString();
  // 48h + a little slack, then split at `from`.
  const all = await recentSpans(2 * 24 * 60 + 5);
  const spans = all.filter((s) => s.start_ts >= from && s.start_ts <= to);
  const prevSpans = all.filter((s) => s.start_ts < from);
  const alerts = (await alertsSince(24)).filter(
    (a) => !a.created_at || a.created_at >= from,
  );
  return buildDigest({ spans, prevSpans, baselines: loadBaselines(), alerts, from, to });
}

/** Compose and store. Skips a window with no spans on either side, so an idle
 *  dev machine doesn't fill up with empty days. */
export async function writeDigest(now = new Date()): Promise<Digest | null> {
  const d = await composeDigest(now);
  if (d.traffic.calls === 0 && d.traffic.prev_traces == null) return null;
  await saveDigest(d);
  return d;
}
