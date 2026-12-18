// POST /api/otlp/v1/traces — OpenTelemetry (OTLP/HTTP) trace ingestion.
//
// Point any OpenTelemetry exporter here and pulse keeps the LLM spans:
//   OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=https://<pulse host>/api/otlp/v1/traces
//   OTEL_EXPORTER_OTLP_HEADERS=Authorization=Bearer%20<ingest key>
// (or OTEL_EXPORTER_OTLP_ENDPOINT=https://<pulse host>/api/otlp, which
// exporters complete with /v1/traces).
//
// Auth is the same as POST /api/spans: hosted mode needs the site's ingest key
// as a Bearer token, and the key decides the site. Self-hosted is open unless
// PULSE_INGEST_KEY is set. Protobuf and JSON bodies are accepted, gzipped or
// not. Spans that aren't LLM work are dropped; see lib/otlp/core.ts.
import { NextRequest, NextResponse } from 'next/server';
import { gunzipSync } from 'node:zlib';
import { insertSpans } from '@/lib/db';
import { ingestSite, isResponse } from '@/lib/hosted/context';
import { MAX_SPANS_PER_BATCH } from '@/lib/hosted/core';
import {
  MAX_OTLP_BODY_BYTES,
  MAX_OTLP_INFLATED_BYTES,
  OtlpDecodeError,
  decodeJsonTraces,
  decodeProtobufTraces,
  encodeProtobufResponse,
  jsonResponse,
  otlpEncoding,
  toPulseSpans,
  type OtlpSpan,
} from '@/lib/otlp/core';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function fail(encoding: 'protobuf' | 'json' | null, status: number, message: string): NextResponse {
  // OTLP wants a google.rpc.Status body on errors; a JSON message is what
  // exporters log either way, and 4xx other than 429 tells them not to retry.
  return NextResponse.json({ code: status === 413 ? 8 : 3, message }, { status, headers: { 'X-Pulse-Encoding': encoding ?? 'unknown' } });
}

export async function POST(req: NextRequest) {
  const encoding = otlpEncoding(req.headers.get('content-type'));
  if (!encoding) return fail(null, 415, 'use application/x-protobuf or application/json');

  const siteId = await ingestSite(req);
  if (isResponse(siteId)) return siteId;

  const declared = Number(req.headers.get('content-length') ?? '0');
  if (declared > MAX_OTLP_BODY_BYTES) return fail(encoding, 413, 'request body too large');

  let body = new Uint8Array(await req.arrayBuffer());
  if (body.length > MAX_OTLP_BODY_BYTES) return fail(encoding, 413, 'request body too large');

  const contentEncoding = (req.headers.get('content-encoding') ?? '').trim().toLowerCase();
  if (contentEncoding === 'gzip') {
    try {
      body = new Uint8Array(gunzipSync(body, { maxOutputLength: MAX_OTLP_INFLATED_BYTES }));
    } catch {
      return fail(encoding, 400, 'could not gunzip the request body, or it is too large');
    }
  } else if (contentEncoding && contentEncoding !== 'identity') {
    return fail(encoding, 415, `unsupported content-encoding ${contentEncoding}`);
  }

  let decoded: OtlpSpan[];
  try {
    if (encoding === 'protobuf') decoded = decodeProtobufTraces(body);
    else decoded = decodeJsonTraces(JSON.parse(new TextDecoder().decode(body)));
  } catch (err) {
    const msg = err instanceof OtlpDecodeError ? err.message : 'malformed request body';
    return fail(encoding, 400, msg);
  }

  const { spans, skipped, invalid } = toPulseSpans(decoded);
  const accepted = spans.slice(0, MAX_SPANS_PER_BATCH);
  const overflow = spans.length - accepted.length;
  const inserted = await insertSpans(siteId, accepted);

  const rejected = invalid + overflow;
  const parts: string[] = [];
  if (invalid > 0) parts.push(`${invalid} span(s) had missing ids or times`);
  if (overflow > 0) parts.push(`${overflow} LLM span(s) over the ${MAX_SPANS_PER_BATCH}-span batch limit`);
  const message = parts.join('; ');

  const headers = {
    'X-Pulse-Inserted': String(inserted),
    'X-Pulse-Skipped': String(skipped),
  };
  if (encoding === 'protobuf') {
    return new NextResponse(encodeProtobufResponse(rejected, message), {
      status: 200,
      headers: { 'Content-Type': 'application/x-protobuf', ...headers },
    });
  }
  return NextResponse.json(jsonResponse(rejected, message), { status: 200, headers });
}
