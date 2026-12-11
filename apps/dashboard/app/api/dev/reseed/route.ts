// POST /api/dev/reseed — DEV ONLY.
// Recomputes the current site's baselines from its recent spans using the
// seedFromRecentSpans helper. Call this after Phase 1 to anchor the σ-bands
// to the actual healthy distribution before running drift phases.
import { NextRequest, NextResponse } from 'next/server';
import { seedFromRecentSpans } from '@/lib/baselines';
import { siteContext, isResponse } from '@/lib/hosted/context';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest) {
  const ctx = await siteContext(req, { write: true, needOwner: true });
  if (isResponse(ctx)) return ctx;
  const baselines = await seedFromRecentSpans(ctx.siteId, 200);
  return NextResponse.json({ ok: true, baselines });
}
