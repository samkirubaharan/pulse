// GET  /api/advisor — fresh AI-Advisor notes derived from the shared window,
//                     merged with any persisted/open notes from DuckDB.
// POST /api/advisor  — { id, action: 'dismiss' | 'actioned' } state change.
import { NextRequest, NextResponse } from 'next/server';
import {
  recentSpans,
  listAdvisorNotes,
  upsertAdvisorNote,
  dismissAdvisorNote,
  closeLegacyAdvisorNotes,
} from '@/lib/db';
import { WINDOW_MINUTES } from '@/lib/rules';
import { loadBaselines } from '@/lib/baselines';
import { generateAdvisorNotes } from '@/lib/advisor';
import { z } from 'zod';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

declare global {
  // eslint-disable-next-line no-var
  var __legacyAdvisorClosed: boolean | undefined;
}

export async function GET() {
  if (!globalThis.__legacyAdvisorClosed) {
    globalThis.__legacyAdvisorClosed = true;
    await closeLegacyAdvisorNotes().catch(() => {});
  }
  const spans = await recentSpans(WINDOW_MINUTES);
  const baselines = loadBaselines();
  const fresh = generateAdvisorNotes(spans, baselines);
  // Persist (dedupes on kind+title+status).
  for (const n of fresh) await upsertAdvisorNote(n);
  const stored = await listAdvisorNotes();
  // Prefer the latest instance per (kind,title) — stored rows carry the id
  // we need for dismissal.
  return NextResponse.json(stored);
}

const PostSchema = z.object({
  id: z.number().int().positive(),
  action: z.enum(['dismiss', 'actioned']),
});

export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => null);
  const parsed = PostSchema.safeParse(body);
  if (!parsed.success)
    return NextResponse.json({ ok: false, error: 'validation' }, { status: 400 });
  if (parsed.data.action === 'dismiss') {
    await dismissAdvisorNote(parsed.data.id);
  } else {
    await dismissAdvisorNote(parsed.data.id); // same effect for now: hide
  }
  return NextResponse.json({ ok: true });
}
