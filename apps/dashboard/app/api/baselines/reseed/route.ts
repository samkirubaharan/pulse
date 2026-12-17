// POST /api/baselines/reseed — reset the σ-bands from the spans after one of
// your own changes, and record when and why.
//   body: { since: ISO time of the change marker, reason: string,
//           marker?: { field, from, to } }
//   409 when fewer than 10 calls have run since the change.
// GET  /api/baselines/reseed — the reseed history, newest first.
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { loadReseedHistory, reseedSince, ReseedError } from '@/lib/baselines';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const Body = z.object({
  since: z.string().min(10).max(40),
  reason: z.string().trim().min(1).max(300),
  marker: z
    .object({ field: z.string().max(40), from: z.string().max(200), to: z.string().max(200) })
    .nullable()
    .optional(),
});

export async function POST(req: NextRequest) {
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ ok: false, error: 'validation' }, { status: 400 });
  try {
    const { result: _result, ...entry } = await reseedSince(parsed.data);
    return NextResponse.json({ ok: true, entry });
  } catch (err) {
    if (err instanceof ReseedError)
      return NextResponse.json({ ok: false, error: err.message }, { status: 409 });
    throw err;
  }
}

export async function GET() {
  return NextResponse.json([...loadReseedHistory()].reverse());
}
