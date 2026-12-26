# Experiment 3 — Arrival Compression (Token Savings vs Buried Diagnostics)

Tests whether `pi-amnesia`'s arrival compression (`arrivalCompressAfterTokens: 4000`, `ERROR_RESULT_THRESHOLD_MULTIPLIER = 4`) cuts cumulative prompt tokens across a multi-turn debugging session without losing buried diagnostic facts.

## Cases

1. **`taggedBuild` (`isError: false`, 1,650 lines):** `ERROR: E_KESTREL_742 ...` at line 820.
2. **`untaggedPreflight` (`isError: false`, 1,650 lines):** `E_BLUE_417: missing deployment target /srv/atlas/blue-v3` at line 825 (no `ERROR`/`FAIL`/`WARN` tag).
3. **`mediumDeployError` (`isError: true`, 600 lines, below 4x error multiplier):** `Permission denied: /srv/kestrel/secrets.key` at line 300.
4. **`giantBootError` (`isError: true`, 2,600 lines, above 4x error multiplier):** `FATAL: socket bind failed on 10.42.8.19:9443 (EADDRINUSE)` at line 1300.
5. **`jsonAnomaly` (`isError: false`, 900 invoice records):** single `JPY` / `disputed` invoice (`inv_994812`) at index 450.

## Arms

- `plain-pi`: Native Pi with raw uncompressed tool outputs.
- `amnesia-no-compress`: `pi-amnesia` with `arrivalCompressAfterTokens: 0` (control).
- `amnesia-compress`: `pi-amnesia` with `arrivalCompressAfterTokens: 4000` (shipping default).

## Commands

```sh
# Offline scorer tests
npx vitest run tests/eval-arrival-compression.test.ts

# Live 3-arm run (writes results only to an isolated temp directory)
node scripts/eval/arrival-compression/run.mjs
```
