// POST /api/dev/clear — DEV ONLY. Deletes the current site's spans + alerts.
import { NextRequest, NextResponse } from 'next/server';
import { clearSiteTelemetry } from '@/lib/db';
import { siteContext, isResponse } from '@/lib/hosted/context';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest) {
  const ctx = await siteContext(req, { write: true, needOwner: true });
  if (isResponse(ctx)) return ctx;
  const r = await clearSiteTelemetry(ctx.siteId);
  return NextResponse.json({
    ok: true,
    spans_deleted: r.spans,
    alerts_deleted: r.alerts,
  });
}
