This benchmark compares native Pi with two Pi + Amnesia continuations on GitHub Copilot Luna. Both Amnesia variants fork the same session history. One keeps the shipping pressure warning and the other disables it. All variants use their normal compaction cadence.

```sh
node scripts/eval/run.mjs --plan
npx vitest run tests/eval-scoring.test.ts
```

The plan and scorer tests run offline. The live run defaults to `github-copilot/gpt-6-luna` using the configured Pi credential file (`PI_CODING_AGENT_DIR/auth.json` or `~/.pi/agent/auth.json`) and requires a full 40-character commit SHA for a bundle containing compression, archival, and pressure warnings. Override the provider, model, or credential path with `PI_EVAL_PROVIDER`, `PI_EVAL_MODEL`, and `PI_EVAL_AUTH_FILE`. Use a commit with the new worker scheduling too when measuring shipping defaults. Run from this repository with its locked dependencies installed.

```sh
node scripts/eval/run.mjs --run COMMIT_SHA
```

The command prints the isolated temporary directory and writes `result.json` there. The run can start up to 260 model requests across the primer and arms. Each complete session has a 280,000-token input fixture limit, estimated from prompt text. An arm that finishes without producing a new compaction cut (amnesia-owned for Amnesia arms) or that leaves original or correction fixture prompts raw past the cut fails loudly instead of publishing an invalid score. A request accepted by Copilot can consume account credits. The report's `sdkCatalogEstimatedUsd` field comes from the pinned Pi SDK's model catalog rates and is separate from GitHub Copilot's request-based account charges; compare `requestsByStage` alongside tokens. A request with unavailable usage is counted separately.

The three cases exercise a replacement, a scoped change, and a retraction. The scorer records `firstWriteCorrect`, whether any accepted write was stale even if a later write fixed it, the final object, an exact source literal, and a short review checklist. Each foreground request records `visibleEvidence`, `visibleStale`, `visibleExpected`, `visibleStaleInWorkingContext` (respecting `sections` `null` deletions), and whether the warning was visible.

`usage` reports continuation-only totals per arm; `fullSessionUsage` adds the shared `primer` requests once to each Amnesia continuation for direct comparison against `plain`. Avoid adding `primer` twice when totaling the overall bill for one benchmark run. Note that models with very large context windows (such as 1M-token models) may not hit native compaction within `maxSourceTokens` on the `plain` arm.

## Additional Task Suites

- `scripts/eval/silent-constraints/` — 5 early repo constraints + 1 correction tested after 4 chained compactions with zero hint to recall (`tests/eval-silent-constraints.test.ts`).
- `scripts/eval/multi-session-archive/` — cross-session project archive transfer across fresh sessions (`tests/eval-multi-session-archive.test.ts`).
- `scripts/eval/arrival-compression/` — cumulative token savings vs buried diagnostic retention across large noisy logs and JSON payloads (`tests/eval-arrival-compression.test.ts`).
- `scripts/eval/revision-resistance/` — replacements, double revisions, scoped overrides, retractions, and reverts across 3 compactions (`tests/eval-revision-resistance.test.ts`).
- `scripts/eval/exact-provenance/` — lossless recovery of exact artifacts, checksums, stack frames, JWKS/issuer, and hex/flag literals after 3 chained compactions (`tests/eval-exact-provenance.test.ts`).
- `scripts/eval/abstention-guard/` — active controls, retracted-rule phantom revivals, and never-decided topic hallucinations after 2 chained compactions (`tests/eval-abstention-guard.test.ts`).
- `scripts/eval/long-horizon-overflow/` — 12 evolving repository rules (6 steady, 4 revised, 2 retracted) across 6 chained compactions with zero hint to recall (`tests/eval-long-horizon-overflow.test.ts`).

The `exact-provenance` and `long-horizon-overflow` runners also support the `amnesia-tuned` arm (`observeAfterTokens` at 55% of `compactAfterTokens`, `workerMemoryMaxTokens: 4000`), asymmetric worker-model overrides (`PI_EVAL_WORKER_MODEL`, `PI_EVAL_WORKER_PROVIDER`, `PI_EVAL_OBSERVE_TOKENS`, `PI_EVAL_WORKER_MEMORY_TOKENS`, `PI_EVAL_SUMMARY_TOKENS`), and per-stage USD cost breakdowns (`usage.costUsd` and `usage.costByStage`).

Run outputs stay in local temporary directories and are never committed to the repository.
