// GET /api/alerts — current alert inbox, newest first.
//
// Query params:
//   ?flow=<flow>          filter alerts to traces in this health flow
//   ?journey=<id>         filter alerts to traces in this journey
//   ?status=open|acked|resolved|all     default = all
//   ?minutes=<n>          lookback window (default: the shared window)
//
import { NextRequest, NextResponse } from 'next/server';
import { recentAlerts, recentSpans } from '@/lib/db';
import { loadBaselines } from '@/lib/baselines';
import { isFiltered, keepTraceIds, parseSlice } from '@/lib/slices';
import { WINDOW_MINUTES } from '@/lib/rules';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  const slice = parseSlice(req.nextUrl.searchParams);
  const status = req.nextUrl.searchParams.get('status') ?? 'all';
  const minutes = Number(req.nextUrl.searchParams.get('minutes') ?? WINDOW_MINUTES);

  let alerts = await recentAlerts(200);

  if (status !== 'all') {
    alerts = alerts.filter((a) => (a.status ?? 'open') === status);
  }

  if (minutes > 0) {
    const cutoff = Date.now() - minutes * 60_000;
    alerts = alerts.filter((a) => {
      if (!a.created_at) return true;
      const t = Date.parse(a.created_at);
      if (!Number.isFinite(t)) return true;
      return t >= cutoff;
    });
  }

  if (isFiltered(slice)) {
    const spans = await recentSpans(minutes > 0 ? minutes : WINDOW_MINUTES);
    const keep = keepTraceIds(spans, loadBaselines(), slice);
    alerts = alerts.filter((a) => a.trace_id != null && keep.has(a.trace_id));
  }

  return NextResponse.json(alerts);
}
