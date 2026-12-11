// POST /api/spans — zod-validate and bulk-insert spans.
//
// Self-hosted: open, or guarded by PULSE_INGEST_KEY when that is set.
// Hosted: needs "Authorization: Bearer <ingest key>"; the key decides which
// site the spans belong to, so a sender can only ever write to its own site.
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { insertSpans } from '@/lib/db';
import { ingestSite, isResponse } from '@/lib/hosted/context';
import { MAX_SPANS_PER_BATCH } from '@/lib/hosted/core';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const SpanSchema = z.object({
  trace_id: z.string().min(1),
  span_id: z.string().min(1),
  parent_span_id: z.string().nullable(),
  kind: z.enum(['retrieval', 'tool_call', 'llm_call', 'judge']),
  start_ts: z.string().min(1),
  end_ts: z.string().min(1),
  latency_ms: z.number().nonnegative(),
  attrs: z.record(z.any()).default({}),
});

const BodySchema = z.object({ spans: z.array(SpanSchema).max(MAX_SPANS_PER_BATCH) });

export async function POST(req: NextRequest) {
  const siteId = await ingestSite(req);
  if (isResponse(siteId)) return siteId;
  let json: unknown;
  try {
    json = await req.json();
  } catch {
    return NextResponse.json(
      { ok: false, error: 'invalid-json' },
      { status: 400 },
    );
  }
  const parsed = BodySchema.safeParse(json);
  if (!parsed.success) {
    return NextResponse.json(
      { ok: false, error: 'validation', issues: parsed.error.issues },
      { status: 400 },
    );
  }
  const inserted = await insertSpans(siteId, parsed.data.spans);
  return NextResponse.json({ ok: true, inserted });
}
