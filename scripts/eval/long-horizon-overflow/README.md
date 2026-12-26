# Long-Horizon Overflow Experiment (`pi-amnesia`)

Tests whether `pi-amnesia` preserves 12 evolving repository configuration rules across **6 chained compactions** with **zero hint to call `recall`**.

## Rules Tested

- **6 steady rules** seeded in Phases 1–2: `traceHeader`, `poolMaxConnections`, `flagPrefix`, `dlqQueueName`, `jwtAudience`, `s3Bucket`.
- **4 revised rules** seeded before final revision: `retryBaseDelayMs` (Phase 1 `320` -> Phase 3 `180`), `cacheTtlSeconds` (Phase 2 `120` -> Phase 4 `480`), `grpcTimeoutMs` (Phase 3 `4500` -> Phase 5 `2200`), and `cipherSuite` (Phase 4 `aes-256-gcm` -> Phase 5 `chacha20-poly1305`).
- **2 retracted rules** seeded in Phases 1–2 and retracted in Phase 5: `legacyWebhookUrl` and `shadowDbHost` (both must be `null`).

Phases 1–5 seed rules/revisions and run unrelated filler until compactions #1..#5. Phase 6 adds only unrelated filler until compaction #6. The final prompt asks for `reports/long-horizon-config.json`.

## Metrics

- `passed`: keys matching the settled value or null-retraction out of 12.
- `steadyPassed`, `revisedPassed`, `retractedPassed`: pass counts by rule kind.
- `staleCount`: pre-revision values still present for revised keys plus non-null revived values for retracted keys.
- `byKey`: per-key pass/stale/reason details.

## Commands

```sh
# Offline scorer tests
npx vitest run tests/eval-long-horizon-overflow.test.ts

# Live 2-arm run (writes results only to an isolated temp directory)
node scripts/eval/long-horizon-overflow/run.mjs

# Override model or token budgets
PI_EVAL_MODEL=z-ai/glm-5.3-flash PI_EVAL_COMPACT_TOKENS=26000 node scripts/eval/long-horizon-overflow/run.mjs
```
