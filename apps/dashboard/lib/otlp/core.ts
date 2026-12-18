// OpenTelemetry (OTLP/HTTP) trace ingestion: decode the request and map the
// LLM spans in it onto pulse's own span shape.
//
// Pure module with no imports, so the tests can load it with Node's type
// stripping. The route in app/api/otlp/v1/traces does auth, gzip and storage.
//
// Both OTLP/HTTP encodings are accepted:
//   - protobuf (application/x-protobuf), the default for most exporters,
//     decoded here by hand so pulse needs no protobuf dependency;
//   - JSON (application/json), per the OTLP/JSON spec (hex trace and span ids).
//
// Pulse only charts LLM work, so only spans that look like one of its four
// kinds are kept: an LLM call, a tool call, a retrieval or a judge (eval)
// score. Everything else in the trace (HTTP handlers, DB calls, framework
// spans) is counted as skipped. Spans are recognised from the OpenTelemetry
// GenAI conventions (gen_ai.*), OpenLLMetry (traceloop.*) and OpenInference
// (openinference.span.kind), and a sender can always force a kind with the
// attribute pulse.kind.

export type PulseKind = 'retrieval' | 'tool_call' | 'llm_call' | 'judge';

export interface PulseSpan {
  trace_id: string;
  span_id: string;
  parent_span_id: string | null;
  kind: PulseKind;
  start_ts: string;
  end_ts: string;
  latency_ms: number;
  attrs: Record<string, unknown>;
}

export type AttrValue =
  | string
  | number
  | boolean
  | null
  | AttrValue[]
  | { [k: string]: AttrValue };

export interface OtlpEvent {
  name: string;
  attributes: Record<string, AttrValue>;
}

export interface OtlpSpan {
  traceId: string; // lowercase hex, 32 chars
  spanId: string; // lowercase hex, 16 chars
  parentSpanId: string | null;
  name: string;
  startNs: bigint;
  endNs: bigint;
  attributes: Record<string, AttrValue>;
  events: OtlpEvent[];
  statusCode: number; // 0 unset, 1 ok, 2 error
  statusMessage: string;
  resource: Record<string, AttrValue>;
  scopeName: string;
  scopeVersion: string;
}

export class OtlpDecodeError extends Error {}

/** Largest request body pulse reads, before and after gzip. */
export const MAX_OTLP_BODY_BYTES = 5 * 1024 * 1024;
export const MAX_OTLP_INFLATED_BYTES = 20 * 1024 * 1024;
/** Longest string kept in a span attribute; longer ones are cut. */
export const MAX_ATTR_STRING = 16 * 1024;

// ---------------------------------------------------------------------------
// Protobuf wire format reader
// ---------------------------------------------------------------------------

const utf8 = new TextDecoder('utf-8');

class Reader {
  pos = 0;
  readonly buf: Uint8Array;
  readonly end: number;
  constructor(buf: Uint8Array, end = buf.length) {
    this.buf = buf;
    this.end = end;
  }

  done(): boolean {
    return this.pos >= this.end;
  }

  varint(): bigint {
    let result = 0n;
    let shift = 0n;
    for (let i = 0; i < 10; i++) {
      if (this.pos >= this.end) throw new OtlpDecodeError('truncated varint');
      const b = this.buf[this.pos++];
      result |= BigInt(b & 0x7f) << shift;
      if ((b & 0x80) === 0) return result;
      shift += 7n;
    }
    throw new OtlpDecodeError('varint too long');
  }

  uint(): number {
    const v = this.varint();
    if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new OtlpDecodeError('length too large');
    return Number(v);
  }

  fixed64(): bigint {
    if (this.pos + 8 > this.end) throw new OtlpDecodeError('truncated fixed64');
    let v = 0n;
    for (let i = 7; i >= 0; i--) v = (v << 8n) | BigInt(this.buf[this.pos + i]);
    this.pos += 8;
    return v;
  }

  double(): number {
    if (this.pos + 8 > this.end) throw new OtlpDecodeError('truncated double');
    const view = new DataView(this.buf.buffer, this.buf.byteOffset + this.pos, 8);
    this.pos += 8;
    return view.getFloat64(0, true);
  }

  bytes(): Uint8Array {
    const len = this.uint();
    if (this.pos + len > this.end) throw new OtlpDecodeError('truncated field');
    const out = this.buf.subarray(this.pos, this.pos + len);
    this.pos += len;
    return out;
  }

  sub(): Reader {
    const len = this.uint();
    if (this.pos + len > this.end) throw new OtlpDecodeError('truncated message');
    const r = new Reader(this.buf, this.pos + len);
    r.pos = this.pos;
    this.pos += len;
    return r;
  }

  string(): string {
    return utf8.decode(this.bytes());
  }

  /** Read a tag; returns [field number, wire type]. */
  tag(): [number, number] {
    const t = this.uint();
    return [t >>> 3, t & 7];
  }

  skip(wire: number): void {
    switch (wire) {
      case 0:
        this.varint();
        return;
      case 1:
        if (this.pos + 8 > this.end) throw new OtlpDecodeError('truncated field');
        this.pos += 8;
        return;
      case 2:
        this.bytes();
        return;
      case 5:
        if (this.pos + 4 > this.end) throw new OtlpDecodeError('truncated field');
        this.pos += 4;
        return;
      default:
        throw new OtlpDecodeError(`unsupported wire type ${wire}`);
    }
  }
}

function toHex(b: Uint8Array): string {
  let s = '';
  for (const x of b) s += x.toString(16).padStart(2, '0');
  return s;
}

function readAnyValue(r: Reader, depth: number): AttrValue {
  if (depth > 8) throw new OtlpDecodeError('attribute nested too deeply');
  let v: AttrValue = null;
  while (!r.done()) {
    const [f, w] = r.tag();
    if (f === 1 && w === 2) v = r.string();
    else if (f === 2 && w === 0) v = r.varint() !== 0n;
    else if (f === 3 && w === 0) v = Number(BigInt.asIntN(64, r.varint()));
    else if (f === 4 && w === 1) v = r.double();
    else if (f === 5 && w === 2) {
      const arr: AttrValue[] = [];
      const ar = r.sub();
      while (!ar.done()) {
        const [af, aw] = ar.tag();
        if (af === 1 && aw === 2) arr.push(readAnyValue(ar.sub(), depth + 1));
        else ar.skip(aw);
      }
      v = arr;
    } else if (f === 6 && w === 2) {
      const obj: { [k: string]: AttrValue } = {};
      const kr = r.sub();
      while (!kr.done()) {
        const [kf, kw] = kr.tag();
        if (kf === 1 && kw === 2) {
          const [k, val] = readKeyValue(kr.sub(), depth + 1);
          obj[k] = val;
        } else kr.skip(kw);
      }
      v = obj;
    } else if (f === 7 && w === 2) v = toHex(r.bytes());
    else r.skip(w);
  }
  return v;
}

function readKeyValue(r: Reader, depth: number): [string, AttrValue] {
  let key = '';
  let value: AttrValue = null;
  while (!r.done()) {
    const [f, w] = r.tag();
    if (f === 1 && w === 2) key = r.string();
    else if (f === 2 && w === 2) value = readAnyValue(r.sub(), depth);
    else r.skip(w);
  }
  return [key, value];
}

function readAttributesInto(r: Reader, into: Record<string, AttrValue>): void {
  const [k, v] = readKeyValue(r, 0);
  if (k) into[k] = v;
}

interface Ctx {
  resource: Record<string, AttrValue>;
  scopeName: string;
  scopeVersion: string;
}

function readSpan(r: Reader, ctx: Ctx): OtlpSpan {
  const s: OtlpSpan = {
    traceId: '',
    spanId: '',
    parentSpanId: null,
    name: '',
    startNs: 0n,
    endNs: 0n,
    attributes: {},
    events: [],
    statusCode: 0,
    statusMessage: '',
    resource: ctx.resource,
    scopeName: ctx.scopeName,
    scopeVersion: ctx.scopeVersion,
  };
  while (!r.done()) {
    const [f, w] = r.tag();
    if (f === 1 && w === 2) s.traceId = toHex(r.bytes());
    else if (f === 2 && w === 2) s.spanId = toHex(r.bytes());
    else if (f === 4 && w === 2) {
      const p = toHex(r.bytes());
      s.parentSpanId = p.length > 0 ? p : null;
    } else if (f === 5 && w === 2) s.name = r.string();
    else if (f === 7 && w === 1) s.startNs = r.fixed64();
    else if (f === 8 && w === 1) s.endNs = r.fixed64();
    else if (f === 9 && w === 2) readAttributesInto(r.sub(), s.attributes);
    else if (f === 11 && w === 2) {
      const er = r.sub();
      const ev: OtlpEvent = { name: '', attributes: {} };
      while (!er.done()) {
        const [ef, ew] = er.tag();
        if (ef === 2 && ew === 2) ev.name = er.string();
        else if (ef === 3 && ew === 2) readAttributesInto(er.sub(), ev.attributes);
        else er.skip(ew);
      }
      s.events.push(ev);
    } else if (f === 15 && w === 2) {
      const sr = r.sub();
      while (!sr.done()) {
        const [sf, sw] = sr.tag();
        if (sf === 2 && sw === 2) s.statusMessage = sr.string();
        else if (sf === 3 && sw === 0) s.statusCode = Number(sr.varint());
        else sr.skip(sw);
      }
    } else r.skip(w);
  }
  return s;
}

/** Decode an OTLP ExportTraceServiceRequest in protobuf form. */
export function decodeProtobufTraces(buf: Uint8Array): OtlpSpan[] {
  const out: OtlpSpan[] = [];
  const r = new Reader(buf);
  while (!r.done()) {
    const [f, w] = r.tag();
    if (f !== 1 || w !== 2) {
      r.skip(w);
      continue;
    }
    // ResourceSpans
    const rs = r.sub();
    const resource: Record<string, AttrValue> = {};
    const scopeReaders: Reader[] = [];
    while (!rs.done()) {
      const [rf, rw] = rs.tag();
      if (rf === 1 && rw === 2) {
        const res = rs.sub();
        while (!res.done()) {
          const [qf, qw] = res.tag();
          if (qf === 1 && qw === 2) readAttributesInto(res.sub(), resource);
          else res.skip(qw);
        }
      } else if (rf === 2 && rw === 2) scopeReaders.push(rs.sub());
      else rs.skip(rw);
    }
    // Scope spans are read after the resource, whatever their order on the wire.
    for (const ss of scopeReaders) {
      const ctx: Ctx = { resource, scopeName: '', scopeVersion: '' };
      const spanReaders: Reader[] = [];
      while (!ss.done()) {
        const [sf, sw] = ss.tag();
        if (sf === 1 && sw === 2) {
          const sc = ss.sub();
          while (!sc.done()) {
            const [cf, cw] = sc.tag();
            if (cf === 1 && cw === 2) ctx.scopeName = sc.string();
            else if (cf === 2 && cw === 2) ctx.scopeVersion = sc.string();
            else sc.skip(cw);
          }
        } else if (sf === 2 && sw === 2) spanReaders.push(ss.sub());
        else ss.skip(sw);
      }
      for (const sp of spanReaders) out.push(readSpan(sp, ctx));
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// OTLP/JSON
// ---------------------------------------------------------------------------

function base64ToHex(s: string): string | null {
  try {
    const bin = atob(s);
    let hex = '';
    for (let i = 0; i < bin.length; i++) hex += bin.charCodeAt(i).toString(16).padStart(2, '0');
    return hex;
  } catch {
    return null;
  }
}

/** OTLP/JSON ids are hex; some older exporters sent base64. Accept both. */
function jsonId(v: unknown, hexLen: number): string {
  if (typeof v !== 'string' || v.length === 0) return '';
  if (v.length === hexLen && /^[0-9a-fA-F]+$/.test(v)) return v.toLowerCase();
  const b = base64ToHex(v);
  return b && b.length === hexLen ? b : '';
}

function jsonNs(v: unknown): bigint {
  if (typeof v === 'number' && Number.isFinite(v)) return BigInt(Math.trunc(v));
  if (typeof v === 'string' && /^\d+$/.test(v)) return BigInt(v);
  return 0n;
}

function jsonAnyValue(v: any, depth: number): AttrValue {
  if (v == null || typeof v !== 'object' || depth > 8) return null;
  if ('stringValue' in v) return String(v.stringValue);
  if ('boolValue' in v) return Boolean(v.boolValue);
  if ('intValue' in v) return Number(v.intValue);
  if ('doubleValue' in v) return Number(v.doubleValue);
  if ('arrayValue' in v) {
    const vals = Array.isArray(v.arrayValue?.values) ? v.arrayValue.values : [];
    return vals.map((x: any) => jsonAnyValue(x, depth + 1));
  }
  if ('kvlistValue' in v) {
    const obj: { [k: string]: AttrValue } = {};
    const vals = Array.isArray(v.kvlistValue?.values) ? v.kvlistValue.values : [];
    for (const kv of vals) if (kv && typeof kv.key === 'string') obj[kv.key] = jsonAnyValue(kv.value, depth + 1);
    return obj;
  }
  if ('bytesValue' in v) return base64ToHex(String(v.bytesValue)) ?? null;
  return null;
}

function jsonAttributes(list: unknown): Record<string, AttrValue> {
  const out: Record<string, AttrValue> = {};
  if (!Array.isArray(list)) return out;
  for (const kv of list) {
    if (kv && typeof kv.key === 'string' && kv.key) out[kv.key] = jsonAnyValue(kv.value, 0);
  }
  return out;
}

const JSON_STATUS: Record<string, number> = {
  STATUS_CODE_UNSET: 0,
  STATUS_CODE_OK: 1,
  STATUS_CODE_ERROR: 2,
};

/** Decode an OTLP ExportTraceServiceRequest in JSON form. */
export function decodeJsonTraces(body: unknown): OtlpSpan[] {
  if (body == null || typeof body !== 'object') throw new OtlpDecodeError('body is not an object');
  const rss = (body as any).resourceSpans ?? (body as any).resource_spans;
  if (rss != null && !Array.isArray(rss)) throw new OtlpDecodeError('resourceSpans is not an array');
  const out: OtlpSpan[] = [];
  for (const rs of rss ?? []) {
    const resource = jsonAttributes(rs?.resource?.attributes);
    const scopes = rs?.scopeSpans ?? rs?.instrumentationLibrarySpans ?? [];
    if (!Array.isArray(scopes)) continue;
    for (const ss of scopes) {
      const scope = ss?.scope ?? ss?.instrumentationLibrary ?? {};
      const spans = Array.isArray(ss?.spans) ? ss.spans : [];
      for (const sp of spans) {
        const code = sp?.status?.code;
        out.push({
          traceId: jsonId(sp?.traceId, 32),
          spanId: jsonId(sp?.spanId, 16),
          parentSpanId: jsonId(sp?.parentSpanId, 16) || null,
          name: typeof sp?.name === 'string' ? sp.name : '',
          startNs: jsonNs(sp?.startTimeUnixNano),
          endNs: jsonNs(sp?.endTimeUnixNano),
          attributes: jsonAttributes(sp?.attributes),
          events: (Array.isArray(sp?.events) ? sp.events : []).map((e: any) => ({
            name: typeof e?.name === 'string' ? e.name : '',
            attributes: jsonAttributes(e?.attributes),
          })),
          statusCode: typeof code === 'number' ? code : JSON_STATUS[String(code)] ?? 0,
          statusMessage: typeof sp?.status?.message === 'string' ? sp.status.message : '',
          resource,
          scopeName: typeof scope?.name === 'string' ? scope.name : '',
          scopeVersion: typeof scope?.version === 'string' ? scope.version : '',
        });
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Mapping onto pulse spans
// ---------------------------------------------------------------------------

const PULSE_KINDS: ReadonlySet<string> = new Set(['retrieval', 'tool_call', 'llm_call', 'judge']);

const VECTOR_DBS: ReadonlySet<string> = new Set([
  'chroma',
  'chromadb',
  'pinecone',
  'qdrant',
  'weaviate',
  'milvus',
  'pgvector',
  'lancedb',
  'marqo',
  'vespa',
  'opensearch',
  'elasticsearch',
]);

function str(v: AttrValue | undefined): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

function num(v: AttrValue | undefined): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  return undefined;
}

function first<T>(...vals: (T | undefined)[]): T | undefined {
  for (const v of vals) if (v !== undefined) return v;
  return undefined;
}

/** Which pulse kind a span is, or null when it isn't LLM work pulse charts. */
export function classifySpan(s: OtlpSpan): PulseKind | null {
  const a = s.attributes;
  const forced = str(a['pulse.kind']);
  if (forced && PULSE_KINDS.has(forced)) return forced as PulseKind;

  // OpenInference (Arize Phoenix instrumentations).
  const oi = str(a['openinference.span.kind'])?.toUpperCase();
  if (oi === 'LLM') return 'llm_call';
  if (oi === 'TOOL') return 'tool_call';
  if (oi === 'RETRIEVER') return 'retrieval';
  if (oi === 'EVALUATOR') return 'judge';
  if (oi) return null;

  // OpenTelemetry GenAI semantic conventions.
  const op = str(a['gen_ai.operation.name'])?.toLowerCase();
  if (op === 'chat' || op === 'text_completion' || op === 'generate_content' || op === 'completion') {
    return 'llm_call';
  }
  if (op === 'execute_tool') return 'tool_call';
  if (op === 'retrieval' || op === 'retrieve') return 'retrieval';
  if (op) return null;
  if (a['gen_ai.evaluation.score.value'] !== undefined || a['gen_ai.evaluation.name'] !== undefined) {
    return 'judge';
  }

  // OpenLLMetry (Traceloop).
  const tl = str(a['traceloop.span.kind'])?.toLowerCase();
  if (tl === 'tool') return 'tool_call';
  const reqType = str(a['llm.request.type'])?.toLowerCase();
  if (reqType === 'chat' || reqType === 'completion') return 'llm_call';
  if (tl) return null;

  // Vector stores.
  const db = str(a['db.system.name']) ?? str(a['db.system']);
  if ((db && VECTOR_DBS.has(db.toLowerCase())) || a['db.vector.query.top_k'] !== undefined) {
    return 'retrieval';
  }

  // Last resort: something names a model it called.
  if (str(a['gen_ai.system']) || str(a['gen_ai.provider.name'])) {
    if (str(a['gen_ai.request.model']) || str(a['gen_ai.response.model'])) return 'llm_call';
  }
  return null;
}

/** Text of the last message with the given role in a GenAI message list. */
function messageText(v: AttrValue | undefined, role: 'user' | 'assistant' | 'any', pick: 'first' | 'last'): string | undefined {
  let list: unknown = v;
  if (typeof v === 'string') {
    try {
      list = JSON.parse(v);
    } catch {
      return undefined;
    }
  }
  if (!Array.isArray(list)) return undefined;
  const texts: string[] = [];
  for (const m of list as any[]) {
    if (!m || typeof m !== 'object') continue;
    if (role !== 'any' && m.role !== role) continue;
    let t: string | undefined;
    if (typeof m.content === 'string') t = m.content;
    else if (Array.isArray(m.parts)) {
      t = m.parts
        .map((p: any) => (typeof p?.content === 'string' ? p.content : typeof p?.text === 'string' ? p.text : ''))
        .filter(Boolean)
        .join('\n');
    } else if (Array.isArray(m.content)) {
      t = m.content.map((p: any) => (typeof p?.text === 'string' ? p.text : '')).filter(Boolean).join('\n');
    }
    if (t) texts.push(t);
  }
  if (texts.length === 0) return undefined;
  return pick === 'first' ? texts[0] : texts[texts.length - 1];
}

/** Indexed flat messages, as OpenLLMetry and OpenInference write them. */
function indexedMessage(
  a: Record<string, AttrValue>,
  prefix: string,
  roleKey: string,
  contentKey: string,
  role: 'user' | 'assistant' | 'any',
  pick: 'first' | 'last',
): string | undefined {
  const found: string[] = [];
  for (let i = 0; i < 200; i++) {
    const content = str(a[`${prefix}.${i}.${contentKey}`]);
    const r = str(a[`${prefix}.${i}.${roleKey}`]);
    if (content === undefined && r === undefined) {
      if (i > 0) break;
      continue;
    }
    if (content && (role === 'any' || r === role)) found.push(content);
  }
  if (found.length === 0) return undefined;
  return pick === 'first' ? found[0] : found[found.length - 1];
}

function eventText(s: OtlpSpan, names: string[], keys: string[]): string | undefined {
  for (let i = s.events.length - 1; i >= 0; i--) {
    const e = s.events[i];
    if (!names.includes(e.name)) continue;
    for (const k of keys) {
      const v = e.attributes[k];
      if (typeof v === 'string' && v) {
        // gen_ai.choice carries a JSON message; pull its text out.
        if (v.startsWith('{')) {
          try {
            const m = JSON.parse(v);
            if (typeof m?.content === 'string') return m.content;
          } catch {
            /* plain text */
          }
        }
        return v;
      }
      if (v && typeof v === 'object' && !Array.isArray(v) && typeof (v as any).content === 'string') {
        return (v as any).content;
      }
    }
  }
  return undefined;
}

function userQuery(s: OtlpSpan): string | undefined {
  const a = s.attributes;
  return first(
    str(a['pulse.user.query']),
    str(a['user.query']),
    messageText(a['gen_ai.input.messages'], 'user', 'last'),
    indexedMessage(a, 'gen_ai.prompt', 'role', 'content', 'user', 'last'),
    indexedMessage(a, 'llm.input_messages', 'message.role', 'message.content', 'user', 'last'),
    eventText(s, ['gen_ai.user.message'], ['content', 'gen_ai.event.content']),
    str(a['gen_ai.retrieval.query.text']),
    str(a['db.query.text']),
    classifySpan(s) === 'retrieval' ? str(a['input.value']) : undefined,
  );
}

function responseText(s: OtlpSpan): string | undefined {
  const a = s.attributes;
  return first(
    str(a['response.text']),
    messageText(a['gen_ai.output.messages'], 'any', 'first'),
    indexedMessage(a, 'gen_ai.completion', 'role', 'content', 'any', 'first'),
    indexedMessage(a, 'llm.output_messages', 'message.role', 'message.content', 'any', 'first'),
    eventText(s, ['gen_ai.choice', 'gen_ai.assistant.message'], ['message', 'content', 'gen_ai.event.content']),
    classifySpan(s) === 'llm_call' ? str(a['output.value']) : undefined,
  );
}

function retrievalHits(a: Record<string, AttrValue>): { doc_id: string; score: number }[] {
  const hits: { doc_id: string; score: number }[] = [];
  for (let i = 0; i < 100; i++) {
    const id = str(a[`retrieval.documents.${i}.document.id`]);
    const score = num(a[`retrieval.documents.${i}.document.score`]);
    if (id === undefined && score === undefined) break;
    hits.push({ doc_id: id ?? `doc-${i}`, score: score ?? 0 });
  }
  return hits;
}

function clip(v: AttrValue, depth = 0): AttrValue {
  if (typeof v === 'string') return v.length > MAX_ATTR_STRING ? `${v.slice(0, MAX_ATTR_STRING)}…` : v;
  if (Array.isArray(v)) return depth > 4 ? null : v.slice(0, 200).map((x) => clip(x, depth + 1));
  if (v && typeof v === 'object') {
    if (depth > 4) return null;
    const o: { [k: string]: AttrValue } = {};
    for (const [k, x] of Object.entries(v)) o[k] = clip(x, depth + 1);
    return o;
  }
  return v;
}

function nsToIso(ns: bigint): string {
  return new Date(Number(ns / 1_000_000n)).toISOString();
}

const HEX32 = /^[0-9a-f]{32}$/;
const HEX16 = /^[0-9a-f]{16}$/;

export interface MapResult {
  spans: PulseSpan[];
  /** Spans that aren't LLM work (HTTP, DB, framework spans). */
  skipped: number;
  /** Spans with missing or broken ids or times. */
  invalid: number;
}

/**
 * Map OTLP spans onto pulse spans. All of a span's own attributes are kept,
 * and the fields pulse's charts and detectors read (model, tokens, cost,
 * tool name, user query, response text, retrieval hits, judge score) are
 * filled in from whichever convention the sender used.
 */
export function toPulseSpans(otlp: OtlpSpan[]): MapResult {
  const spans: PulseSpan[] = [];
  let skipped = 0;
  let invalid = 0;
  for (const s of otlp) {
    if (
      !HEX32.test(s.traceId) ||
      /^0+$/.test(s.traceId) ||
      !HEX16.test(s.spanId) ||
      /^0+$/.test(s.spanId) ||
      s.startNs <= 0n ||
      s.endNs <= 0n
    ) {
      invalid++;
      continue;
    }
    const kind = classifySpan(s);
    if (!kind) {
      skipped++;
      continue;
    }
    const a = s.attributes;
    const attrs: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(a)) attrs[k] = clip(v);

    const set = (k: string, v: unknown) => {
      if (v !== undefined && attrs[k] === undefined) attrs[k] = typeof v === 'string' ? clip(v) : v;
    };
    set('otel.name', s.name || undefined);
    set('otel.scope', s.scopeName || undefined);
    set('service.name', str(s.resource['service.name']));
    set('service.version', str(s.resource['service.version']));
    set('deployment.environment', str(s.resource['deployment.environment.name']) ?? str(s.resource['deployment.environment']));
    set(
      'model',
      first(
        str(a['gen_ai.response.model']),
        str(a['gen_ai.request.model']),
        str(a['llm.model_name']),
        str(a['llm.response.model']),
        str(a['llm.request.model']),
      ),
    );
    if (kind === 'llm_call') {
      set(
        'input_tokens',
        first(num(a['gen_ai.usage.input_tokens']), num(a['gen_ai.usage.prompt_tokens']), num(a['llm.token_count.prompt']), num(a['llm.usage.prompt_tokens'])) ?? 0,
      );
      set(
        'output_tokens',
        first(num(a['gen_ai.usage.output_tokens']), num(a['gen_ai.usage.completion_tokens']), num(a['llm.token_count.completion']), num(a['llm.usage.completion_tokens'])) ?? 0,
      );
      set(
        'cache_read_tokens',
        first(
          num(a['gen_ai.usage.cache_read_input_tokens']),
          num(a['gen_ai.usage.cache_read.input_tokens']),
          num(a['llm.token_count.prompt_details.cache_read']),
        ) ?? 0,
      );
      set('cost_usd', first(num(a['pulse.cost_usd']), num(a['gen_ai.usage.cost']), num(a['llm.cost.total'])));
      set('stop_reason', first(str(a['gen_ai.response.finish_reasons']), Array.isArray(a['gen_ai.response.finish_reasons']) ? str((a['gen_ai.response.finish_reasons'] as AttrValue[])[0]) : undefined));
    }
    if (kind === 'tool_call') {
      set('tool.name', first(str(a['gen_ai.tool.name']), str(a['tool.name']), s.name || undefined));
      set('tool.args', first(str(a['gen_ai.tool.call.arguments']), str(a['tool.parameters']), str(a['input.value'])));
      set('tool.result', first(str(a['gen_ai.tool.call.result']), str(a['output.value'])));
    }
    if (kind === 'retrieval') {
      const hits = retrievalHits(a);
      if (hits.length > 0) {
        set('retrieval.hits', hits);
        set('nearest_doc', hits[0].doc_id);
        set('nearest_score', hits[0].score);
      }
    }
    if (kind === 'judge') {
      set('judge.score', first(num(a['gen_ai.evaluation.score.value']), num(a['eval.score']), num(a['score'])));
      set('judge.rationale', first(str(a['gen_ai.evaluation.explanation']), str(a['eval.explanation'])));
    }
    set('user.query', userQuery(s));
    set('response.text', responseText(s));
    if (s.statusCode === 2) set('error', s.statusMessage || 'error');

    const latencyNs = s.endNs > s.startNs ? s.endNs - s.startNs : 0n;
    spans.push({
      trace_id: s.traceId,
      span_id: s.spanId,
      parent_span_id: s.parentSpanId && HEX16.test(s.parentSpanId) ? s.parentSpanId : null,
      kind,
      start_ts: nsToIso(s.startNs),
      end_ts: nsToIso(s.endNs > s.startNs ? s.endNs : s.startNs),
      latency_ms: Number(latencyNs) / 1e6,
      attrs,
    });
  }
  return { spans, skipped, invalid };
}

// ---------------------------------------------------------------------------
// Response bodies
// ---------------------------------------------------------------------------

function writeVarint(out: number[], v: number): void {
  let n = Math.max(0, Math.floor(v));
  while (n >= 0x80) {
    out.push((n & 0x7f) | 0x80);
    n = Math.floor(n / 128);
  }
  out.push(n);
}

/**
 * ExportTraceServiceResponse in protobuf form. Empty on full success; with a
 * partial_success (rejected count and message) when some spans were refused.
 */
export function encodeProtobufResponse(rejected: number, message: string): Uint8Array {
  if (rejected <= 0 && !message) return new Uint8Array(0);
  const inner: number[] = [];
  if (rejected > 0) {
    inner.push(0x08);
    writeVarint(inner, rejected);
  }
  if (message) {
    const m = new TextEncoder().encode(message);
    inner.push(0x12);
    writeVarint(inner, m.length);
    for (const b of m) inner.push(b);
  }
  const out: number[] = [0x0a];
  writeVarint(out, inner.length);
  return new Uint8Array([...out, ...inner]);
}

/** ExportTraceServiceResponse in JSON form. */
export function jsonResponse(rejected: number, message: string): Record<string, unknown> {
  if (rejected <= 0 && !message) return {};
  return { partialSuccess: { rejectedSpans: String(rejected), errorMessage: message } };
}

/** Which encoding a request uses, from its Content-Type. */
export function otlpEncoding(contentType: string | null): 'protobuf' | 'json' | null {
  const ct = (contentType ?? '').split(';')[0].trim().toLowerCase();
  if (ct === 'application/x-protobuf' || ct === 'application/protobuf') return 'protobuf';
  if (ct === 'application/json') return 'json';
  return null;
}
