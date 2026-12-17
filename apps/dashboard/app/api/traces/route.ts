// GET /api/traces — paginated trace summaries for the Debug tab.
//
// Query params:
//   ?flow=<flow>          filter to a health flow
//   ?journey=<id>         filter to a journey
//   ?minutes=<n>          lookback window (default: the shared window)
//   ?limit=<n>            cap results (default 200)
import { NextRequest, NextResponse } from 'next/server';
import { listTraces, recentSpans } from '@/lib/db';
import { loadBaselines } from '@/lib/baselines';
import { matches, parseSlice, sliceTraces } from '@/lib/slices';
import { NO_RETRIEVAL } from '@/lib/journeys';
import { WINDOW_MINUTES } from '@/lib/rules';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  const slice = parseSlice(req.nextUrl.searchParams);
  const minutes = Number(req.nextUrl.searchParams.get('minutes') ?? WINDOW_MINUTES);
  const limit = Number(req.nextUrl.searchParams.get('limit') ?? 200);

  const summaries = await listTraces({ minutes, limit });

  // Classify each summary with the same slicer every other screen uses.
  const spans = await recentSpans(minutes);
  const idx = new Map(sliceTraces(spans, loadBaselines()).map((s) => [s.trace.trace_id, s]));

  const flagged = summaries.map((s) => {
    const sl = idx.get(s.trace_id);
    return { ...s, flow: sl?.flow ?? 'healthy', journey: sl?.journey ?? NO_RETRIEVAL };
  });

  const filtered = flagged.filter((s) => {
    const sl = idx.get(s.trace_id);
    return sl ? matches(sl, slice) : slice.flow === 'all' && slice.journey === 'all';
  });
  return NextResponse.json(filtered);
}
