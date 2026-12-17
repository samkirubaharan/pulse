# Pulse

**The observability + V&V platform that checks the pulse of your LLM application.**

> *Your dashboard is green. Your LLM is slipping. Your customer already knows.*

Pulse is two platforms in one surface:

1. **Observability** — tells you *what moved* in production.
2. **Validation & Verification** — locks it in as a regression you can’t fall for again.

Classic metrics (uptime, p95, error rate) were built for deterministic software. A model that quietly gets dumber still returns HTTP 200 — it just takes more turns, burns more tokens, and leaves a lasting dent in your brand. Pulse surfaces the signals that catch that *before the customer does*, and then helps you turn those observations into the test cases you run before the next release.

![Observe — green strip, AI Advisor with three grounded buckets, five σ-banded drift tiles, novel-intent inbox](docs/screenshot-observe.png)

---

## The USP

Three competitors own one stage each; nobody owns the loop.

> **Observe** surfaces a pattern → **Alert** fires when it crosses a line → **Debug** pinpoints the trace → **Verify** locks it in as an eval case → fix → **Observe** confirms.

That loop is Pulse. Four surfaces, one span stream.

| Surface | For | What it answers |
|---|---|---|
| **Observe** | PMs, product owners | How is the agent behaving? What do customers actually ask? Where are we blind? |
| **Alerts** | SRE, on-call | Is something critical going wrong *right now* — drift, cache miss, injection? |
| **Debug** | Engineers | What happened on *this specific trace*? What's the behavioural context? |
| **Verify** | QA, platform teams | Which production observations do I need to lock in as eval cases? |

### Cross-cutting: journeys and health

Every surface respects one filter with two rows.

**Journey** is what the user came to do: the knowledge-base document their question landed nearest to, such as *Registration and passes* or *Visa assistance*. Questions that match nothing well enough (below the 0.45 grounding floor) are **No KB match**, and traces with no retrieval at all are **No retrieval**. Each journey chip carries a small bar of its health mix, so a struggling journey stands out before you click it.

**Health** is how the run went, counted inside the chosen journey:

- **Healthy** — the baseline shape
- **Drift** — σ-band breaches across the primary numeric factors
- **Novel intent** — top retrieval similarity below the grounding floor; your KB has a hole
- **Adversarial** — prompt-injection or jailbreak patterns in the user query
- **Tool-heavy** — more loops, more cost, more places to go wrong

A trace is judged on its worst model call, not its last one, so a trace whose first call blew the output-token band still counts as drift. Pick a slice once on any tab; every other tab inherits it via `?journey=<id>&flow=<flow>` on the URL. The classification lives in one place, `apps/dashboard/lib/slices.ts`.

### Cross-cutting: one rule, one window

Every screen reads the same window of spans (24 hours by default, `PULSE_WINDOW_MINUTES` to change it), and every drift tile is judged by the same rule as its detector (`apps/dashboard/lib/rules.ts`). A tile on all traffic is red exactly when its alert fires, and amber when it is halfway there. Each tile says why in one line, such as *"4 of the last 10 calls above the band"*. The per-trace event detectors (KB bypass, low grounding, prompt injection) only look at the last 15 minutes, so one old trace doesn't re-alert all day.

![Observe filtered to the Drift flow — tiles waiting for data, chip is live red](docs/screenshot-flow-drift.png)

---

## The four surfaces

### Alerts — verdict without a click

Every card carries severity + detector + status, headline, where/why, companion-metric row for paired signals, and the tripped metric's sparkline with σ-band. Ack / resolve / reopen inline, bulk-resolve, CSV export, "Promote to eval" on every card.

![Alerts — grouped by detector, promote-to-eval on every card](docs/screenshot-alerts.png)

### Debug — flow-aware trace list

Sort by latency, tokens, judge, grounding, turns, or cost. Open any row to pin behavioural context (this trace vs σ-band baseline) on the trace detail page.

![Debug — trace explorer with flow filter and sort options](docs/screenshot-debug.png)

### Verify — V&V, observations → eval cases

Promote from Alerts, Novel-Intent, or Advisor. Status workflow: draft → ready → passing/failing/archived. JSONL/JSON export for any eval harness.

![Verify — eval case store with promotion sources](docs/screenshot-verify.png)

---

## Signature features

### 1. The 5 drift factors, σ-banded

Every LLM call emits five universal numeric signals. Pulse σ-bands all five on seeded baselines and never fires on a single sample.

| # | Factor | Catches |
|---|---|---|
| 1 | **Turn count** | Agent silently adding iterations |
| 2 | **Output tokens** | Chattiness / cost creep |
| 3 | **Input + cache_read_tokens** (paired) | Real cache invalidation vs noisy variation |
| 4 | **Latency** | Backend wobble vs real regression (3-consecutive-breach rule) |
| 5 | **Tool calls** (count + composition) | Behavioural shift (the AMD Read:Edit fingerprint) |

Plus three semantic add-ons:

6. **Grounding %** (retrieval-side)
7. **Judge score %** (generation-side, Sonnet 4.6)
8. **Novel-Intent inbox** — queries that fell below the grounding floor, grouped by nearest KB doc

### 2. AI Advisor

On the Observe tab. Three grounded buckets that read observed metrics and tell you:

- **Things to note** — signals that are moving but haven't crossed an alert threshold yet
- **Things to internalise** — step-changes that have stabilised; baseline rebase candidates
- **Things to enhance** — eval candidates, KB gaps, cost tweaks (direct "Promote to eval" buttons)

Every note cites the metric it fired on. No LLM hallucination — stage-safe, deterministic, auditable.

### 3. Alert cards: verdict without a click

Each card carries the whole story before the click:

- **Headline** — what fired. *"Output tokens +23% over baseline σ-band"*
- **Where** — nearest KB doc or cluster
- **Why** — 1-line judge rationale from the worst sample
- **Trend** — sparkline of the tripped metric, σ-band shaded
- **Companion metric** — for paired signals (cache invalidation shows both lines)
- **Actions** — Ack, Resolve, Open trace, Promote to eval

### 4. Debug: Alert → Trace with behavioural context

Each trace detail pins its values against the σ-band baseline: turns, output tokens, latency, grounding. Engineers see *why this trace was pulled* without leaving the page.

Spans are coloured by kind (retrieval=indigo, tool_call=amber, llm_call=sky, judge=emerald). Proportional duration bars, kind-specific details on expand.

### 5. Verify: observations → eval cases

Every production observation becomes a candidate test case.

- Promote **Alerts** → prefilled with headline + why + trace id
- Promote **Novel intents** → prefilled with the gap query + nearest doc
- Promote **Advisor** notes → prefilled with kind + body
- Or type a new case manually

Status progresses `draft → ready → passing | failing | archived`. Export to JSONL/JSON and pipe into any external eval harness. Each case tags its origin so a reviewer can trace it back to the signal that produced it.

**Run them in place** with the eval runner. It loads the reviewed cases (`ready`, `passing`, `failing`) from the running dashboard, sends each query through the real agent, grades the answer, and prints pass/fail per case plus a summary:

```bash
pnpm evals                       # needs ANTHROPIC_API_KEY and the dashboard running
pnpm evals -- --write-status     # also set each case to passing/failing on Verify
pnpm evals -- --file pulse-evals.jsonl --status all --tag refund
```

Grading reads the case's *Expected behavior*. Lines starting with `contains:`, `not contains:`, `any of: a | b` or `regex: /…/i` are checked in code; any other text is a rubric for the Sonnet judge, which sees the query, the expectation and the answer. A case passes when every check holds and the judge agrees. The runner exits non-zero if any case fails, so it can gate a release.

`--record answers.json` keeps the agent's answers; `--replay answers.json` grades them again with no model calls, which is how CI exercises the runner (see `apps/simulator/evals/`). Prose-only cases are skipped in replay, since nothing can grade them without the judge.

### 6. Change markers: did I cause this drift?

A σ-band tells you the agent's behaviour moved. The next question is whether you moved it. Every `llm_call` span now carries two kinds of categorical field:

| Origin | Span attrs | What it is |
|---|---|---|
| **Yours** | `config.model`, `config.prompt` + `config.prompt_hash`, `config.tools_hash`, `config.kb_hash` | What you chose to run: requested model, system prompt, tool schemas, knowledge base |
| **Provider** | `served.model`, `served.service_tier` | What the provider says it actually ran |

The agent stamps these with `shortHash()` from `@pulse/telemetry` (first 10 hex chars of a SHA-256; objects hash with sorted keys). A **change marker** is the call where one of them took a different value from the call before. A categorical field has no σ, so any change is flagged. A served-model change on the same call as a requested-model change counts as yours. Older spans with only `model` and `system_prompt_mode` still get prompt and model markers.

Markers show up in three places:

- **Drift tiles:** dashed vertical lines, violet for your changes and amber for provider ones.
- **Changes strip:** under the tiles, the last five changes with from → to, the time, and a link to the first trace on the new config.
- **Advisor:** three notes read the drift factors either side of a marker. They compare the 10 samples before with the 10 after, stopping at the next marker, and report deltas in baseline σ.
  - **Change impact:** what your latest change did, for example *"turns +1 (+3.3σ), output tokens +80 (+4.0σ)"*. If you meant it, reseed. If not, revert.

**Reseed after this change.** Your own latest change in the strip has a *Reseed after this change* button. It asks why, then resets the normal ranges from the calls after the change and records when, from which point and why in `data/baselines-history.json`. It needs at least 10 calls since the change, and a metric with fewer than 10 new samples keeps its old range. Provider changes get no button: those are what Pulse is there to catch. The strip shows the last reseed and its reason, so a reset is never silent.
  - **Provider change:** the served model or tier changed with no change on your side.
  - **Silent drift:** two or more factors are out of band over the last 10 samples with no marker at all. That is drift you didn't cause, so don't reseed it away.

`GET /api/stats` returns the markers as `changes`. The logic is pure functions in `apps/dashboard/lib/changes.ts`, tested in `tests/changes.test.ts`.

### 7. Daily digest: the day, written out

The dashboard shows how the agent behaves to whoever has it open. The digest is for everyone else. Once a day Pulse reads the last 24 hours of spans and writes down, in plain words:

1. **A verdict.** Steady, one thing to watch, your change moved things, the provider changed something, or silent drift (behaviour moved with nothing changed).
2. **What changed.** Every change marker in the day, yours or the provider's, with what each one moved.
3. **Where each drift factor ended the day**, against its normal range and against the day before.
4. **Alerts, flows and knowledge-base misses.** Detectors that fired, grouped and worst first; how the conversations split across flows; the questions the knowledge base couldn't answer.
5. **A "look at" list**, in order. It keeps the reseed rule: reseed the baselines after a change you meant, never to quiet silent drift.

It's rule-based like the advisor, so it needs no model call or API key. Read it on the **Digest** tab, page back through earlier days, or copy it out as Markdown.

| Setting | Default | |
|---|---|---|
| `PULSE_DIGEST_CRON` | `0 8 * * *` | When to write it (node-cron syntax). `off` turns it off. |
| `PULSE_DIGEST_TZ` | server time zone | IANA zone for the schedule, e.g. `Europe/London`. |

The logic is pure functions in `apps/dashboard/lib/digest.ts`, tested in `tests/digest.test.ts`. Digests are stored in DuckDB, one per day.

### 8. Statistical methodology (non-negotiable)

- σ-band over seeded baselines (mean ± k·σ, N ≥ 5+ runs). **No hardcoded ±%.**
- Distributional gates — a single sample never fires an alert.
- Multi-metric pairing — some signals mean nothing alone (factor #3 is the canonical case).
- Consecutive-breach rule — latency fires on the latest 3 calls in a row out of band; a streak that has recovered is history.
- Tool mix is compared with the mix seeded into the baseline (Jensen–Shannon divergence over the last 20 tool calls), so a slow drift or a lasting shift is still caught hours later. With no seeded mix yet it compares the two halves of the window.
- Step-change tolerance — plateaus rebase, not spam.

---

## Tests

The detectors, the shared rules, the journey and flow classifier, the traffic strip and the eval runner's grading are pure functions, so they're tested directly, with no dependencies to install (Node 22.18+):

```
pnpm test
```

CI runs the same suite on every push to `main` and every pull request.

---

## Architecture

```
pulse/
├── apps/
│   ├── agent/           Customer Support Assistant (hand-rolled, clean spans)
│   ├── simulator/       Phase scenarios (healthy/drift/novel/adversarial)
│   └── dashboard/       Next.js — Observe / Alerts / Debug / Verify
├── packages/
│   └── telemetry/       Span SDK (~50 lines, wraps Anthropic SDK)
└── data/
    ├── spans.duckdb     Column-store, zero ops
    └── baselines.json   Seeded σ-band baselines per tile
```

| Layer | Pick | Why |
|---|---|---|
| Runtime | Node.js + TypeScript | One language across agent + dashboard |
| Agent LLM | Claude Haiku 4.5 | Fast, cheap |
| Judge LLM | Claude Sonnet 4.6 | Higher-quality scoring, offline batches |
| Embeddings | `@xenova/transformers` (MiniLM) | Local, free |
| Dashboard | Next.js 14 (App Router) | One process, UI + API + cron |
| UI | shadcn/ui + Tremor + Tailwind | Dashboard components out of the box |
| Charts | Recharts | σ-band shading |
| Store | DuckDB (single file) | Column-store speed on spans |
| Ingestion | `POST /api/spans` | No OTel collector / broker |
| Alerting | `node-cron` → in-app bell | Simple, free |
| Stats | hand-rolled σ-band + JSD | Working math, not clever math |

All MIT / Apache 2.0. Runs locally with `pnpm dev`.

---

## Quickstart

```bash
# 1. Install
pnpm install

# 2. Start the dashboard (http://localhost:3000)
pnpm --filter @pulse/dashboard dev

# 3. Seed demo spans + alerts (dev-only endpoint)
curl -X POST http://localhost:3000/api/dev/seed

# 4. Fire scenario traffic through the real agent (requires ANTHROPIC_API_KEY)
pnpm --filter @pulse/simulator start -- --phase all
```

Open each tab and try the Flow filter at the top — every surface slices.

---

## API surface

### Ingestion
- `POST /api/spans` — zod-validated span batch insert

### Query
- `GET /api/stats?journey=<id>&flow=<flow>` — Observe tiles (σ-banded, each with its `state` from the shared rule), the traffic strip, and `changes`, the change markers in the window
- `GET /api/alerts?journey=…&flow=…&status=…&minutes=…` — alert inbox
- `GET /api/flows?journey=<id>` — `{ window_minutes, flows, journeys }`: each journey with its health mix, and health counts inside the chosen journey
- `GET /api/traces?journey=…&flow=…&minutes=…` — trace summaries for Debug
- `GET /api/traces/[id]` — one trace, all spans

### Lifecycle
- `PATCH /api/alerts/[id]` — open | acked | resolved
- `POST  /api/alerts/bulk`  — bulk resolve by ids
- `GET   /api/alerts/export?format=csv|json`

### Validation & Verification
- `GET  /api/evals`                  — list eval cases
- `POST /api/evals`                  — create case (manual or promoted)
- `PATCH /api/evals/[id]`            — status transitions
- `DELETE /api/evals/[id]`           — remove
- `GET  /api/evals/export?format=jsonl|json`

### AI Advisor
- `GET  /api/advisor` — fresh + persisted grounded notes. Titles are stable (*"KB gap near Visa assistance"*); the counts are in the body, so a note updates instead of being added again.
- `POST /api/advisor` — dismiss

### Baselines
- `POST /api/baselines/reseed` — `{ since, reason, marker? }`: reset the bands from the spans after a change of yours, and record it
- `GET  /api/baselines/reseed` — the reseed history, newest first

### Digest
- `GET  /api/digest` — newest stored digest (composed on the spot if none is stored yet) and the stored days
- `GET  /api/digest?day=YYYY-MM-DD` — one stored day; `?fresh=1` composes the last 24 hours without storing; add `&format=md` for Markdown
- `POST /api/digest` — compose the last 24 hours now and store it

---

## Where Pulse stops

Pulse is deliberately not:

- a chat UI for the agent — the agent is observed, not exposed
- a LangChain / LangGraph wrapper — hand-rolled SDK for trace fidelity
- an OTel collector — direct POST ingestion
- auth / multi-tenancy / RBAC (yet — see [ENTERPRISE.md](./ENTERPRISE.md))
- hallucination detection on its own — judge rationale carries it

For the enterprise-grade parity list vs LangSmith and Arize Phoenix, see **[ENTERPRISE.md](./ENTERPRISE.md)**.

---

## Design document

The full design, phases, detectors, span schema, and demo arc are in **[DESIGN.md](./DESIGN.md)** (v4).

---

## Credits

Pulse was prompted by Sam K M’s Medium piece *"Securing Your LLM Tooling Against Silent Drift — Learning Alongside AMD"* (2026), and the five-factor drift mapping comes directly from that work.

The "observations → evals" loop that Verify closes was framed by [Priya Subbukutti](https://www.linkedin.com/in/priyasubbukutti/) in a LinkedIn exchange: *"how you connect what you observe in a live workflow back to the cases you test before the next release"*. Pulse's answer: every production signal gets a one-click promotion to a Verify case.
