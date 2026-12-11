// POST /api/alerts/bulk — bulk resolve by ids. Body: { ids: number[] }
import { NextRequest, NextResponse } from 'next/server';
import { bulkResolveAlerts } from '@/lib/db';
import { z } from 'zod';
import { siteContext, isResponse } from '@/lib/hosted/context';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const Schema = z.object({ ids: z.array(z.number().int().positive()).min(1) });

export async function POST(req: NextRequest) {
  const ctx = await siteContext(req, { write: true });
  if (isResponse(ctx)) return ctx;
  const body = await req.json().catch(() => null);
  const parsed = Schema.safeParse(body);
  if (!parsed.success)
    return NextResponse.json({ ok: false, error: 'validation' }, { status: 400 });
  const resolved = await bulkResolveAlerts(ctx.siteId, parsed.data.ids);
  return NextResponse.json({ ok: true, resolved });
}
