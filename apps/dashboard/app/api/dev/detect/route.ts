// POST /api/dev/detect — DEV ONLY.
// Runs all detectors synchronously against the current site's recent spans
// and inserts any new alerts. Useful when the HMR cron has lost its closure
// or when you want to force-tick the pipeline without waiting 15s.
import { NextRequest, NextResponse } from 'next/server';
import { detectForSite } from '@/lib/cron';
import { siteContext, isResponse } from '@/lib/hosted/context';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest) {
  const ctx = await siteContext(req, { write: true });
  if (isResponse(ctx)) return ctx;
  const r = await detectForSite(ctx.siteId);
  return NextResponse.json({
    ok: true,
    span_count: r.spans,
    detectors_returned: r.returned,
    inserted: r.inserted,
    skipped_dup: r.skipped,
    by_detector: r.byDetector,
  });
}
