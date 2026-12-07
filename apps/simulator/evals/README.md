# Sample eval cases

`sample-cases.jsonl` is shaped like the Verify tab's JSONL export. `sample-responses.json`
holds hand-written example answers keyed by case id (not recorded agent output), so the
runner can be tried, and is tested in CI, without an API key:

```
pnpm evals -- --file apps/simulator/evals/sample-cases.jsonl --replay apps/simulator/evals/sample-responses.json
```

Case 5 has only a prose expectation, so it is skipped in replay (no judge) and graded by
the LLM judge in live mode. Case 6 is a draft, so it only runs with `--status all`.
