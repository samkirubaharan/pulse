# Sending OpenTelemetry traces to pulse

If your app already emits OpenTelemetry traces, point its exporter at pulse.
No pulse SDK and no code changes are needed.

```
OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=https://<your pulse host>/api/otlp/v1/traces
OTEL_EXPORTER_OTLP_TRACES_PROTOCOL=http/protobuf
OTEL_EXPORTER_OTLP_HEADERS=Authorization=Bearer%20<your ingest key>
```

- **Hosted pulse:** the ingest key comes from the Account page, one per site.
  The key decides which site the spans land in.
- **Self-hosted pulse:** no key is needed unless you set `PULSE_INGEST_KEY`.
- `OTEL_EXPORTER_OTLP_ENDPOINT=https://<host>/api/otlp` works too; exporters
  add `/v1/traces` themselves.
- Both OTLP/HTTP encodings work: protobuf (`application/x-protobuf`) and JSON
  (`application/json`), gzipped or not. gRPC isn't supported, so use the
  HTTP exporter.

## What pulse keeps

Pulse charts LLM work, so it keeps four kinds of span and drops the rest of
the trace (HTTP handlers, database calls, framework wrappers):

| pulse kind | Recognised from |
|---|---|
| `llm_call` | `gen_ai.operation.name` = `chat`, `text_completion` or `generate_content`; `openinference.span.kind` = `LLM`; `llm.request.type` = `chat` or `completion` |
| `tool_call` | `gen_ai.operation.name` = `execute_tool`; `openinference.span.kind` = `TOOL`; `traceloop.span.kind` = `tool` |
| `retrieval` | `openinference.span.kind` = `RETRIEVER`; a vector store in `db.system` (Pinecone, Qdrant, Chroma, Weaviate, Milvus, pgvector and others) |
| `judge` | `gen_ai.evaluation.*`; `openinference.span.kind` = `EVALUATOR` |

Set the attribute `pulse.kind` on any span to force its kind.

That covers the OpenTelemetry GenAI conventions, OpenLLMetry (Traceloop) and
OpenInference (Arize Phoenix) instrumentations for OpenAI, Anthropic,
LangChain, LlamaIndex and others.

Each kept span keeps all of its own attributes. Pulse also fills in the
fields its charts and detectors read, from whichever convention was used:
`model`, `input_tokens`, `output_tokens`, `cache_read_tokens`, `cost_usd`
(only when the span carries a cost, or set `pulse.cost_usd`), `tool.name`,
`tool.args`, `tool.result`, `retrieval.hits`, `nearest_doc`,
`nearest_score`, `judge.score`, `judge.rationale`, `user.query`,
`response.text`, `error` (from an error status), `service.name` and
`otel.name`. Strings over 16 KB are cut.

## Examples

Python, with OpenLLMetry:

```python
# pip install traceloop-sdk
from traceloop.sdk import Traceloop
Traceloop.init(app_name="support-bot")  # reads the OTEL_EXPORTER_OTLP_* settings above
```

Python or Node, with any OpenTelemetry SDK: set the three settings above and
use the OTLP/HTTP span exporter.

Already running an OpenTelemetry Collector? Add pulse as an exporter:

```yaml
exporters:
  otlphttp/pulse:
    traces_endpoint: https://<your pulse host>/api/otlp/v1/traces
    headers:
      Authorization: Bearer <your ingest key>
service:
  pipelines:
    traces:
      exporters: [otlphttp/pulse]
```

## Responses

- `200` with an empty body (protobuf) or `{}` (JSON) when every span was
  accepted or skipped. Headers `X-Pulse-Inserted` and `X-Pulse-Skipped` say
  how many of each.
- `200` with `partial_success` when spans had broken ids or times, or a batch
  held more than 1,000 LLM spans.
- `400` for a body that can't be decoded, `401` for a missing or wrong key,
  `413` over 5 MB, `415` for another content type or encoding.

## Not covered yet

OTLP logs and metrics, and OTLP over gRPC.
