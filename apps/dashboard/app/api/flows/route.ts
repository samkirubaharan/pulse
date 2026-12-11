// GET /api/flows — journeys and health flows over the shared window.
//
// Returns { window_minutes, flows, journeys }. ?journey=<id> counts the
// health flows inside that journey, so the filter can show "Registration and
// passes: 40 traces, 3 drifting".
import { NextRequest, NextResponse } from 'next/server';
import { recentSpans, recentAlerts } from '@/lib/db';
import { loadBaselines } from '@/lib/baselines';
import { FLOW_LABELS } from '@/lib/flows';
import { journeyLabel } from '@/lib/journeys';
import { WINDOW_MINUTES } from '@/lib/rules';
import { parseSlice, sliceTraces, summariseSlices } from '@/lib/slices';
import type { FlowsResponse } from '@/lib/types';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  const { journey } = parseSlice(req.nextUrl.searchParams);
  const spans = await recentSpans(WINDOW_MINUTES);
  const slices = sliceTraces(spans, loadBaselines());
  const cutoff = Date.now() - WINDOW_MINUTES * 60_000;
  const alerts = (await recentAlerts(500)).filter(
    (a) => !a.created_at || !Number.isFinite(Date.parse(a.created_at)) || Date.parse(a.created_at) >= cutoff,
  );
  const { flows, journeys } = summariseSlices(
    slices,
    alerts.map((a) => a.trace_id),
    journey,
    { flow: FLOW_LABELS, journey: journeyLabel },
  );
  const body: FlowsResponse = { window_minutes: WINDOW_MINUTES, flows, journeys };
  return NextResponse.json(body);
}
