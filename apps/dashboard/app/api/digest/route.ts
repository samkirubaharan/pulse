// GET  /api/digest              — the newest stored digest (or one written on
//                                 the spot if none is stored yet), plus the
//                                 list of stored days.
//      /api/digest?day=YYYY-MM-DD — that day's stored digest.
//      /api/digest?fresh=1       — the last 24 hours, composed now, not stored.
//      add &format=md            — the digest as Markdown, for pasting.
// POST /api/digest              — compose the last 24 hours now and store it.
import { NextRequest, NextResponse } from 'next/server';
import { getDigest, listDigests } from '@/lib/db';
import { composeDigest, writeDigest } from '@/lib/digestJob';
import type { Digest } from '@/lib/digest';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

function respond(d: Digest | null, format: string | null, days: unknown) {
  if (format === 'md') {
    if (!d) return new NextResponse('No digest for that day.', { status: 404 });
    return new NextResponse(d.markdown, {
      headers: { 'content-type': 'text/markdown; charset=utf-8' },
    });
  }
  return NextResponse.json({ digest: d, days, stored: true });
}

export async function GET(req: NextRequest) {
  const sp = req.nextUrl.searchParams;
  const format = sp.get('format');
  const day = sp.get('day');
  const days = await listDigests();

  if (sp.get('fresh') === '1') {
    const d = await composeDigest();
    if (format === 'md') return respond(d, format, days);
    return NextResponse.json({ digest: d, days, stored: false });
  }
  if (day != null) {
    if (!DAY_RE.test(day))
      return NextResponse.json({ ok: false, error: 'day must be YYYY-MM-DD' }, { status: 400 });
    const d = await getDigest(day);
    if (!d && format !== 'md')
      return NextResponse.json({ digest: null, days, stored: false }, { status: 404 });
    return respond(d, format, days);
  }
  const stored = await getDigest();
  if (stored) return respond(stored, format, days);
  // Nothing stored yet (first day, or the cron hasn't run): compose one so
  // the page isn't empty, without storing it.
  const d = await composeDigest();
  if (format === 'md') return respond(d, format, days);
  return NextResponse.json({ digest: d, days, stored: false });
}

export async function POST() {
  const d = await writeDigest();
  if (!d) return NextResponse.json({ ok: false, error: 'no spans in the last 48 hours' }, { status: 409 });
  return NextResponse.json({ ok: true, digest: d, days: await listDigests(), stored: true });
}
