// Detector cron. Runs every 15s inside the Next.js server process. For each
// site that received spans in the last 15 minutes, pulls those spans, runs
// all 8 detectors against that site's baselines, and inserts new alerts for
// that site (deduped within a 5-min window on (detector, metric_name)).
import cron from 'node-cron';
import { recentSpans, insertAlert, alertExistsRecently, sitesWithRecentSpans } from './db';
import { loadBaselines } from './baselines';
import { runAllDetectors } from './detectors';

declare global {
  // eslint-disable-next-line no-var
  var __cronStarted: boolean | undefined;
}

/** One detector pass over one site. Returns how many alerts were inserted. */
export async function detectForSite(siteId: string): Promise<{ spans: number; returned: number; inserted: number; skipped: number; byDetector: Record<string, number> }> {
  const spans = await recentSpans(siteId, 15);
  const out = { spans: spans.length, returned: 0, inserted: 0, skipped: 0, byDetector: {} as Record<string, number> };
  if (spans.length === 0) return out;
  const baselines = await loadBaselines(siteId);
  const alerts = runAllDetectors(spans, baselines);
  out.returned = alerts.length;
  for (const a of alerts) {
    out.byDetector[a.detector] = (out.byDetector[a.detector] ?? 0) + 1;
    const exists = await alertExistsRecently(siteId, a.detector, a.metric_name ?? null, 5);
    if (exists) {
      out.skipped++;
      continue;
    }
    await insertAlert(siteId, a);
    out.inserted++;
  }
  return out;
}

export function startCron(): void {
  if (globalThis.__cronStarted) return;
  globalThis.__cronStarted = true;

  // node-cron accepts "*/15 * * * * *" for every-15-seconds (6-field form).
  cron.schedule('*/15 * * * * *', async () => {
    let sites: string[] = [];
    try {
      sites = await sitesWithRecentSpans(15);
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn('[cron] could not list sites', err);
      return;
    }
    for (const siteId of sites) {
      try {
        await detectForSite(siteId);
      } catch (err) {
        // One site's failure shouldn't stop the others.
        // eslint-disable-next-line no-console
        console.warn(`[cron] detector pass failed for site ${siteId}`, err);
      }
    }
  });

  // eslint-disable-next-line no-console
  console.log('[cron] detector loop started (every 15s)');
}
