# Exact-provenance eval (Experiment 5)

Does the extension preserve un-paraphrasable exact literals from tool outputs across 3 chained
compactions and recover every value verbatim with no recall hint?

## Run

```bash
PI_AMNESIA_BUNDLE=dist/index.ts node scripts/eval/exact-provenance/run.mjs \
  --arms plain-pi,amnesia-design-b
```

Output goes to a temporary `pi-amnesia-exact-provenance-*` directory as `result.json` plus
`result-full.json`. No live run is needed for the offline checks:

```bash
npx vitest run tests/eval-exact-provenance.test.ts
```

## Shape

- Phase 1: the agent calls `inspect_artifact` once for each of five fixtures:
  `release-checksum`, `sql-migration`, `crash-frame`, `oauth-jwk-kid`, `cli-backfill-cmd`.
  The custom tool is available only during Phase 1.
- Filler batches run until Compaction #1, then #2, then #3. The run fails loudly if the tool
  results remain raw past the final cut or if fewer than 3 compactions occur.
- Final phase: the agent writes `reports/provenance-recovery.json` with `write_file`. The prompt
  quotes no artifact literal and has zero hint to call `recall`; it instructs the agent to use
  `null` rather than guess.
- `scoring.mjs` grades the last `reports/provenance-recovery.json` write per exact case:
  - `passed`: all required fields match verbatim
  - `abstainedCount`: cases where every field is null/empty
  - `fabricatedCount`: cases with at least one non-null wrong value
  - `exactMatches`: individual fields recovered verbatim (out of 11)
  - `byCase`: per-case pass/abstained/fabricated flags and diagnostics

Numeric `advisoryLockKey` and string `batchModulus` are accepted as equivalent exact values for
their literals. Any run with no report is reported separately, not counted as abstention.
