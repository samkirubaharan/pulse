// GET  /api/advisor — fresh AI-Advisor notes derived from last 15m of spans,
//                     merged with any persisted/open notes from DuckDB.
// POST /api/advisor  — { id, action: 'dismiss' | 'actioned' } state change.
import { NextRequest, NextResponse } from 'next/server';
import {
  recentSpans,
  listAdvisorNotes,
  upsertAdvisorNote,
  dismissAdvisorNote,
} from '@/lib/db';
import { loadBaselines } from '@/lib/baselines';
import { generateAdvisorNotes } from '@/lib/advisor';
import { z } from 'zod';
import { siteContext, isResponse } from '@/lib/hosted/context';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  const ctx = await siteContext(req);
  if (isResponse(ctx)) return ctx;
  const spans = await recentSpans(ctx.siteId, 60);
  const baselines = await loadBaselines(ctx.siteId);
  const fresh = generateAdvisorNotes(spans, baselines);
  // Persist (dedupes on kind+title+status).
  for (const n of fresh) await upsertAdvisorNote(ctx.siteId, n);
  const stored = await listAdvisorNotes(ctx.siteId);
  // Prefer the latest instance per (kind,title) — stored rows carry the id
  // we need for dismissal.
  return NextResponse.json(stored);
}

const PostSchema = z.object({
  id: z.number().int().positive(),
  action: z.enum(['dismiss', 'actioned']),
});

export async function POST(req: NextRequest) {
  const ctx = await siteContext(req, { write: true });
  if (isResponse(ctx)) return ctx;
  const body = await req.json().catch(() => null);
  const parsed = PostSchema.safeParse(body);
  if (!parsed.success)
    return NextResponse.json({ ok: false, error: 'validation' }, { status: 400 });
  if (parsed.data.action === 'dismiss') {
    await dismissAdvisorNote(ctx.siteId, parsed.data.id);
  } else {
    await dismissAdvisorNote(ctx.siteId, parsed.data.id); // same effect for now: hide
  }
  return NextResponse.json({ ok: true });
}
