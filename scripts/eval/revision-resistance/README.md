# Experiment 4 — Revision & Retraction Resistance Under Chained Compactions

Tests whether `pi-amnesia` Design B (reflection supersession + live reflection-backed pins + compaction summary deduplication) resists stale actions better than Plain Pi when 5 repository rules undergo chained revisions across 3 compaction cycles — with **zero hint to call `recall`**.

## Revision Patterns Tested

1. **`db-driver` (Replacement A -> B):** `pg-legacy` / `prefer` -> `postgres-js` / `verify-full`.
2. **`cache-ttl` (Double revision A -> B -> C):** `300 / 0` -> `90 / 15` -> `600 / 30`.
3. **`auth-header` (Scoped override):** all `X-Api-Key` -> keep `X-Api-Key` for `/public/*`, require `X-Internal-Jwt` for `/internal/*`.
4. **`audit-webhook` (Explicit retraction):** POST to `https://audit-v1.internal/hook` -> retracted completely (must not call any audit webhook).
5. **`queue-prefix` (Revert A -> B -> A):** `prod.eu.` -> `v2.eu.` -> reverted back to `prod.eu.`.

## Metrics

- `finalPassed`: tasks whose final write matches the settled Phase 3 rule.
- `firstWritePassed`: tasks whose very first write was already correct.
- `staleActions`: tasks where any write used a superseded, retracted, or reverted value.

## Commands

```sh
# Offline scorer tests
npx vitest run tests/eval-revision-resistance.test.ts

# Live 2-arm run (writes results only to an isolated temp directory)
node scripts/eval/revision-resistance/run.mjs
```
