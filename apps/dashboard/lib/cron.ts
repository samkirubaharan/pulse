// Detector cron. Runs every 15s inside the Next.js server process. Reads the
// same window of spans as every screen (lib/rules.ts WINDOW_MINUTES), runs all
// 8 detectors with the same rules the tiles use, and inserts new alerts
// (deduped within a 5-min window on (detector, metric_name)). Per-trace event
// detectors only see the last EVENT_WINDOW_MINUTES, so one old trace doesn't
// re-alert all day.
import cron from 'node-cron';
import { recentSpans, insertAlert, alertExistsRecently } from './db';
import { loadBaselines } from './baselines';
import { runAllDetectors } from './detectors';
import { writeDigest } from './digestJob';
import { WINDOW_MINUTES, EVENT_WINDOW_MINUTES } from './rules';

// Daily digest schedule. Defaults to 08:00 in the server's time zone; set
// PULSE_DIGEST_CRON (node-cron syntax) and PULSE_DIGEST_TZ (IANA name, e.g.
// Europe/London) to move it, or PULSE_DIGEST_CRON=off to turn it off.
const DIGEST_CRON = process.env.PULSE_DIGEST_CRON ?? '0 8 * * *';
const DIGEST_TZ = process.env.PULSE_DIGEST_TZ || undefined;

declare global {
  // eslint-disable-next-line no-var
  var __cronStarted: boolean | undefined;
}

export function startCron(): void {
  if (globalThis.__cronStarted) return;
  globalThis.__cronStarted = true;

  // node-cron accepts "*/15 * * * * *" for every-15-seconds (6-field form).
  cron.schedule('*/15 * * * * *', async () => {
    try {
      const spans = await recentSpans(WINDOW_MINUTES);
      if (spans.length === 0) return;
      const baselines = loadBaselines();
      const eventSince = new Date(Date.now() - EVENT_WINDOW_MINUTES * 60_000).toISOString();
      const alerts = runAllDetectors(spans, baselines, { eventSince });
      for (const a of alerts) {
        const exists = await alertExistsRecently(a.detector, a.metric_name ?? null, 5);
        if (exists) continue;
        await insertAlert(a);
      }
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn('[cron] detector pass failed', err);
    }
  });

  // eslint-disable-next-line no-console
  console.log('[cron] detector loop started (every 15s)');

  if (DIGEST_CRON !== 'off' && cron.validate(DIGEST_CRON)) {
    cron.schedule(
      DIGEST_CRON,
      async () => {
        try {
          const d = await writeDigest();
          // eslint-disable-next-line no-console
          if (d) console.log(`[cron] digest written for ${d.day}: ${d.headline}`);
        } catch (err) {
          // eslint-disable-next-line no-console
          console.warn('[cron] digest failed', err);
        }
      },
      DIGEST_TZ ? { timezone: DIGEST_TZ } : undefined,
    );
    // eslint-disable-next-line no-console
    console.log(`[cron] daily digest scheduled (${DIGEST_CRON}${DIGEST_TZ ? ' ' + DIGEST_TZ : ''})`);
  } else if (DIGEST_CRON !== 'off') {
    // eslint-disable-next-line no-console
    console.warn(`[cron] PULSE_DIGEST_CRON "${DIGEST_CRON}" isn't a valid schedule; digest off`);
  }
}
