// OpenTelemetry ingestion tests: protobuf and JSON decoding, which spans are
// kept, how their attributes map onto pulse's, and the response bodies.
// Node's built-in test runner with type stripping, no dependencies.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync, gunzipSync } from 'node:zlib';
import {
  decodeProtobufTraces,
  decodeJsonTraces,
  toPulseSpans,
  classifySpan,
  encodeProtobufResponse,
  jsonResponse,
  otlpEncoding,
  OtlpDecodeError,
  type OtlpSpan,
} from '../apps/dashboard/lib/otlp/core.ts';

// ---- A tiny protobuf writer, enough to build OTLP requests -----------------

type Field = [number, 'varint', number | bigint] | [number, 'fixed64', bigint] | [number, 'double', number] | [number, 'bytes', Uint8Array] | [number, 'string', string] | [number, 'msg', Field[]];

function varint(v: bigint): number[] {
  const out: number[] = [];
  let n = BigInt.asUintN(64, v);
  while (n >= 0x80n) {
    out.push(Number(n & 0x7fn) | 0x80);
    n >>= 7n;
  }
  out.push(Number(n));
  return out;
}

function encode(fields: Field[]): Uint8Array {
  const out: number[] = [];
  for (const [num, type, value] of fields) {
    if (type === 'varint') {
      out.push(...varint(BigInt(num << 3)), ...varint(BigInt(value as number | bigint)));
    } else if (type === 'fixed64') {
      out.push(...varint(BigInt((num << 3) | 1)));
      let v = value as bigint;
      for (let i = 0; i < 8; i++) {
        out.push(Number(v & 0xffn));
        v >>= 8n;
      }
    } else if (type === 'double') {
      out.push(...varint(BigInt((num << 3) | 1)));
      const b = new Uint8Array(8);
      new DataView(b.buffer).setFloat64(0, value as number, true);
      out.push(...b);
    } else {
      const bytes =
        type === 'bytes' ? (value as Uint8Array) : type === 'string' ? new TextEncoder().encode(value as string) : encode(value as Field[]);
      out.push(...varint(BigInt((num << 3) | 2)), ...varint(BigInt(bytes.length)), ...bytes);
    }
  }
  return new Uint8Array(out);
}

const hex = (s: string) => new Uint8Array(s.match(/../g)!.map((x) => parseInt(x, 16)));

function kv(key: string, value: Field[]): Field {
  return [9, 'msg', [[1, 'string', key], [2, 'msg', value]]];
}
const sv = (s: string): Field[] => [[1, 'string', s]];
const iv = (n: number): Field[] => [[3, 'varint', BigInt(n)]];
const dv = (n: number): Field[] => [[4, 'double', n]];

const TRACE = '0af7651916cd43dd8448eb211c80319c';
const ROOT = 'b7ad6b7169203331';
const CHAT = '00f067aa0ba902b7';
const T0 = 1_765_000_000_000_000_000n; // ns

function protoRequest(): Uint8Array {
  const chatSpan: Field[] = [
    [1, 'bytes', hex(TRACE)],
    [2, 'bytes', hex(CHAT)],
    [4, 'bytes', hex(ROOT)],
    [5, 'string', 'chat claude-sonnet'],
    [6, 'varint', 3],
    [7, 'fixed64', T0 + 1_000_000n],
    [8, 'fixed64', T0 + 1_251_500_000n],
    kv('gen_ai.operation.name', sv('chat')),
    kv('gen_ai.request.model', sv('claude-sonnet')),
    kv('gen_ai.usage.input_tokens', iv(812)),
    kv('gen_ai.usage.output_tokens', iv(97)),
    kv('gen_ai.request.temperature', dv(0.2)),
    [11, 'msg', [[1, 'fixed64', T0 + 2n], [2, 'string', 'gen_ai.user.message'], [3, 'msg', [[1, 'string', 'content'], [2, 'msg', sv('When is the event?')]]]]],
    [15, 'msg', [[3, 'varint', 1]]],
  ];
  const httpSpan: Field[] = [
    [1, 'bytes', hex(TRACE)],
    [2, 'bytes', hex(ROOT)],
    [5, 'string', 'POST /chat'],
    [7, 'fixed64', T0],
    [8, 'fixed64', T0 + 1_300_000_000n],
    kv('http.request.method', sv('POST')),
  ];
  return encode([
    [
      1,
      'msg',
      [
        [1, 'msg', [[1, 'msg', [[1, 'string', 'service.name'], [2, 'msg', sv('support-bot')]]]]],
        [2, 'msg', [[1, 'msg', [[1, 'string', 'opentelemetry.instrumentation.anthropic'], [2, 'string', '0.40.0']]], [2, 'msg', httpSpan], [2, 'msg', chatSpan]]],
      ],
    ],
  ]);
}

// ---- Protobuf ---------------------------------------------------------------

test('decodes an OTLP protobuf request', () => {
  const spans = decodeProtobufTraces(protoRequest());
  assert.equal(spans.length, 2);
  const chat = spans.find((s) => s.spanId === CHAT)!;
  assert.equal(chat.traceId, TRACE);
  assert.equal(chat.parentSpanId, ROOT);
  assert.equal(chat.name, 'chat claude-sonnet');
  assert.equal(chat.startNs, T0 + 1_000_000n);
  assert.equal(chat.attributes['gen_ai.usage.input_tokens'], 812);
  assert.equal(chat.attributes['gen_ai.request.temperature'], 0.2);
  assert.equal(chat.resource['service.name'], 'support-bot');
  assert.equal(chat.scopeName, 'opentelemetry.instrumentation.anthropic');
  assert.equal(chat.events[0].name, 'gen_ai.user.message');
  assert.equal(chat.statusCode, 1);
  const root = spans.find((s) => s.spanId === ROOT)!;
  assert.equal(root.parentSpanId, null);
});

test('keeps the LLM span, skips the HTTP span, and maps its fields', () => {
  const { spans, skipped, invalid } = toPulseSpans(decodeProtobufTraces(protoRequest()));
  assert.equal(skipped, 1);
  assert.equal(invalid, 0);
  assert.equal(spans.length, 1);
  const s = spans[0];
  assert.equal(s.kind, 'llm_call');
  assert.equal(s.trace_id, TRACE);
  assert.equal(s.span_id, CHAT);
  assert.equal(s.parent_span_id, ROOT);
  assert.equal(s.latency_ms, 1250.5);
  assert.equal(s.start_ts, new Date(Number((T0 + 1_000_000n) / 1_000_000n)).toISOString());
  assert.equal(s.attrs.model, 'claude-sonnet');
  assert.equal(s.attrs.input_tokens, 812);
  assert.equal(s.attrs.output_tokens, 97);
  assert.equal(s.attrs.cache_read_tokens, 0);
  assert.equal(s.attrs['user.query'], 'When is the event?');
  assert.equal(s.attrs['service.name'], 'support-bot');
  assert.equal(s.attrs['gen_ai.operation.name'], 'chat');
  assert.equal(s.attrs.error, undefined);
});

test('decodes negative ints, arrays, maps and bytes in attributes', () => {
  const req = encode([
    [
      1,
      'msg',
      [
        [
          2,
          'msg',
          [
            [
              2,
              'msg',
              [
                [1, 'bytes', hex(TRACE)],
                [2, 'bytes', hex(CHAT)],
                [7, 'fixed64', T0],
                [8, 'fixed64', T0 + 5n],
                kv('neg', iv(-3)),
                kv('flag', [[2, 'varint', 1]]),
                kv('list', [[5, 'msg', [[1, 'msg', sv('a')], [1, 'msg', iv(2)]]]]),
                kv('map', [[6, 'msg', [[1, 'msg', [[1, 'string', 'k'], [2, 'msg', sv('v')]]]]]]),
                kv('raw', [[7, 'bytes', hex('beef')]]),
                [99, 'string', 'unknown field is skipped'],
              ],
            ],
          ],
        ],
      ],
    ],
  ]);
  const [s] = decodeProtobufTraces(req);
  assert.equal(s.attributes.neg, -3);
  assert.equal(s.attributes.flag, true);
  assert.deepEqual(s.attributes.list, ['a', 2]);
  assert.deepEqual(s.attributes.map, { k: 'v' });
  assert.equal(s.attributes.raw, 'beef');
});

test('rejects truncated protobuf', () => {
  const full = protoRequest();
  assert.throws(() => decodeProtobufTraces(full.subarray(0, full.length - 7)), OtlpDecodeError);
});

test('gzip round trip decodes the same', () => {
  const body = gunzipSync(gzipSync(protoRequest()));
  assert.equal(decodeProtobufTraces(new Uint8Array(body)).length, 2);
});

// ---- JSON -------------------------------------------------------------------

function jsonRequest(spanOverrides: Record<string, unknown> = {}, attrs: unknown[] = []) {
  return {
    resourceSpans: [
      {
        resource: { attributes: [{ key: 'service.name', value: { stringValue: 'rag-api' } }] },
        scopeSpans: [
          {
            scope: { name: 'openinference.instrumentation.langchain' },
            spans: [
              {
                traceId: TRACE,
                spanId: CHAT,
                parentSpanId: '',
                name: 'retrieve',
                kind: 1,
                startTimeUnixNano: String(T0),
                endTimeUnixNano: String(T0 + 40_000_000n),
                attributes: attrs,
                status: { code: 'STATUS_CODE_ERROR', message: 'index timeout' },
                ...spanOverrides,
              },
            ],
          },
        ],
      },
    ],
  };
}

test('decodes OTLP/JSON and maps an OpenInference retriever', () => {
  const attrs = [
    { key: 'openinference.span.kind', value: { stringValue: 'RETRIEVER' } },
    { key: 'input.value', value: { stringValue: 'refund policy' } },
    { key: 'retrieval.documents.0.document.id', value: { stringValue: 'kb-7' } },
    { key: 'retrieval.documents.0.document.score', value: { doubleValue: 0.82 } },
    { key: 'retrieval.documents.1.document.id', value: { stringValue: 'kb-2' } },
    { key: 'retrieval.documents.1.document.score', value: { doubleValue: 0.4 } },
  ];
  const otlp = decodeJsonTraces(jsonRequest({}, attrs));
  assert.equal(otlp[0].parentSpanId, null);
  assert.equal(otlp[0].statusCode, 2);
  const { spans } = toPulseSpans(otlp);
  const s = spans[0];
  assert.equal(s.kind, 'retrieval');
  assert.equal(s.latency_ms, 40);
  assert.deepEqual(s.attrs['retrieval.hits'], [
    { doc_id: 'kb-7', score: 0.82 },
    { doc_id: 'kb-2', score: 0.4 },
  ]);
  assert.equal(s.attrs.nearest_doc, 'kb-7');
  assert.equal(s.attrs.nearest_score, 0.82);
  assert.equal(s.attrs['user.query'], 'refund policy');
  assert.equal(s.attrs.error, 'index timeout');
  assert.equal(s.attrs['otel.scope'], 'openinference.instrumentation.langchain');
});

test('accepts base64 ids from older JSON exporters and int64 as strings', () => {
  const b64 = (h: string) => btoa(String.fromCharCode(...hex(h)));
  const otlp = decodeJsonTraces(
    jsonRequest({ traceId: b64(TRACE), spanId: b64(CHAT), startTimeUnixNano: Number(1_765_000_000_000_000), endTimeUnixNano: '1765000000002000000' }, [
      { key: 'gen_ai.operation.name', value: { stringValue: 'chat' } },
      { key: 'gen_ai.usage.input_tokens', value: { intValue: '120' } },
    ]),
  );
  assert.equal(otlp[0].traceId, TRACE);
  assert.equal(otlp[0].spanId, CHAT);
  const { spans } = toPulseSpans(otlp);
  assert.equal(spans[0].attrs.input_tokens, 120);
});

test('rejects a JSON body that is not an OTLP request', () => {
  assert.throws(() => decodeJsonTraces('nope'), OtlpDecodeError);
  assert.throws(() => decodeJsonTraces({ resourceSpans: 3 }), OtlpDecodeError);
  assert.deepEqual(decodeJsonTraces({}), []);
});

test('counts spans with broken ids or times as invalid', () => {
  const bad = [
    jsonRequest({ traceId: '00000000000000000000000000000000' }),
    jsonRequest({ spanId: 'xyz' }),
    jsonRequest({ startTimeUnixNano: '0' }),
  ].flatMap((r) => decodeJsonTraces(r));
  const { spans, invalid } = toPulseSpans(bad);
  assert.equal(spans.length, 0);
  assert.equal(invalid, 3);
});

// ---- Classification --------------------------------------------------------

function span(attributes: Record<string, any>, name = 'x'): OtlpSpan {
  return {
    traceId: TRACE,
    spanId: CHAT,
    parentSpanId: null,
    name,
    startNs: T0,
    endNs: T0 + 1_000_000n,
    attributes,
    events: [],
    statusCode: 0,
    statusMessage: '',
    resource: {},
    scopeName: '',
    scopeVersion: '',
  };
}

test('classifies spans from each convention', () => {
  const cases: [Record<string, any>, string | null][] = [
    [{ 'pulse.kind': 'judge' }, 'judge'],
    [{ 'pulse.kind': 'banana', 'gen_ai.operation.name': 'chat' }, 'llm_call'],
    [{ 'gen_ai.operation.name': 'chat' }, 'llm_call'],
    [{ 'gen_ai.operation.name': 'text_completion' }, 'llm_call'],
    [{ 'gen_ai.operation.name': 'generate_content' }, 'llm_call'],
    [{ 'gen_ai.operation.name': 'execute_tool' }, 'tool_call'],
    [{ 'gen_ai.operation.name': 'embeddings' }, null],
    [{ 'gen_ai.operation.name': 'invoke_agent' }, null],
    [{ 'gen_ai.evaluation.score.value': 0.7 }, 'judge'],
    [{ 'openinference.span.kind': 'LLM' }, 'llm_call'],
    [{ 'openinference.span.kind': 'TOOL' }, 'tool_call'],
    [{ 'openinference.span.kind': 'RETRIEVER' }, 'retrieval'],
    [{ 'openinference.span.kind': 'EVALUATOR' }, 'judge'],
    [{ 'openinference.span.kind': 'CHAIN' }, null],
    [{ 'traceloop.span.kind': 'tool' }, 'tool_call'],
    [{ 'traceloop.span.kind': 'workflow' }, null],
    [{ 'llm.request.type': 'chat' }, 'llm_call'],
    [{ 'db.system': 'pinecone' }, 'retrieval'],
    [{ 'db.system.name': 'qdrant' }, 'retrieval'],
    [{ 'db.system': 'postgresql' }, null],
    [{ 'gen_ai.system': 'openai', 'gen_ai.request.model': 'gpt-4o' }, 'llm_call'],
    [{ 'http.request.method': 'GET' }, null],
  ];
  for (const [attrs, want] of cases) {
    assert.equal(classifySpan(span(attrs)), want, JSON.stringify(attrs));
  }
});

test('maps OpenLLMetry prompts, completions and older token names', () => {
  const { spans } = toPulseSpans([
    span({
      'llm.request.type': 'chat',
      'gen_ai.request.model': 'gpt-4o',
      'gen_ai.response.model': 'gpt-4o-2024-08-06',
      'gen_ai.usage.prompt_tokens': 50,
      'gen_ai.usage.completion_tokens': 9,
      'gen_ai.prompt.0.role': 'system',
      'gen_ai.prompt.0.content': 'Be brief.',
      'gen_ai.prompt.1.role': 'user',
      'gen_ai.prompt.1.content': 'first question',
      'gen_ai.prompt.2.role': 'assistant',
      'gen_ai.prompt.2.content': 'first answer',
      'gen_ai.prompt.3.role': 'user',
      'gen_ai.prompt.3.content': 'latest question',
      'gen_ai.completion.0.role': 'assistant',
      'gen_ai.completion.0.content': 'latest answer',
    }),
  ]);
  const a = spans[0].attrs;
  assert.equal(a.model, 'gpt-4o-2024-08-06');
  assert.equal(a.input_tokens, 50);
  assert.equal(a.output_tokens, 9);
  assert.equal(a['user.query'], 'latest question');
  assert.equal(a['response.text'], 'latest answer');
});

test('maps GenAI message attributes, tools and evaluations', () => {
  const llm = toPulseSpans([
    span({
      'gen_ai.operation.name': 'chat',
      'gen_ai.input.messages': JSON.stringify([
        { role: 'system', parts: [{ type: 'text', content: 'sys' }] },
        { role: 'user', parts: [{ type: 'text', content: 'hello there' }] },
      ]),
      'gen_ai.output.messages': JSON.stringify([{ role: 'assistant', parts: [{ type: 'text', content: 'hi!' }] }]),
      'gen_ai.usage.cache_read.input_tokens': 30,
      'gen_ai.response.finish_reasons': ['stop'],
    }),
  ]).spans[0].attrs;
  assert.equal(llm['user.query'], 'hello there');
  assert.equal(llm['response.text'], 'hi!');
  assert.equal(llm.cache_read_tokens, 30);
  assert.equal(llm.stop_reason, 'stop');

  const tool = toPulseSpans([
    span({ 'gen_ai.operation.name': 'execute_tool', 'gen_ai.tool.name': 'lookup_order', 'gen_ai.tool.call.arguments': '{"id":7}' }, 'execute_tool lookup_order'),
  ]).spans[0].attrs;
  assert.equal(tool['tool.name'], 'lookup_order');
  assert.equal(tool['tool.args'], '{"id":7}');

  const judge = toPulseSpans([span({ 'gen_ai.evaluation.name': 'groundedness', 'gen_ai.evaluation.score.value': 0.35, 'gen_ai.evaluation.explanation': 'cites nothing' })]).spans[0]
    .attrs;
  assert.equal(judge['judge.score'], 0.35);
  assert.equal(judge['judge.rationale'], 'cites nothing');
});

test("doesn't overwrite attributes the sender set itself, and cuts very long strings", () => {
  const long = 'x'.repeat(20_000);
  const { spans } = toPulseSpans([
    span({ 'pulse.kind': 'llm_call', model: 'my-name', 'gen_ai.request.model': 'other', input_tokens: 5, cost_usd: 0.01, prompt: long }),
  ]);
  const a = spans[0].attrs;
  assert.equal(a.model, 'my-name');
  assert.equal(a.input_tokens, 5);
  assert.equal(a.cost_usd, 0.01);
  assert.ok((a.prompt as string).length < 17_000);
});

// ---- Responses -------------------------------------------------------------

test('protobuf response is empty on success and carries partial success', () => {
  assert.equal(encodeProtobufResponse(0, '').length, 0);
  const body = encodeProtobufResponse(3, 'bad');
  // field 1 (partial_success) { field 1 varint 3, field 2 "bad" }
  assert.deepEqual([...body], [0x0a, 0x07, 0x08, 0x03, 0x12, 0x03, 0x62, 0x61, 0x64]);
  assert.deepEqual(jsonResponse(0, ''), {});
  assert.deepEqual(jsonResponse(2, 'm'), { partialSuccess: { rejectedSpans: '2', errorMessage: 'm' } });
});

test('picks the encoding from Content-Type', () => {
  assert.equal(otlpEncoding('application/x-protobuf'), 'protobuf');
  assert.equal(otlpEncoding('application/json; charset=utf-8'), 'json');
  assert.equal(otlpEncoding('text/plain'), null);
  assert.equal(otlpEncoding(null), null);
});
