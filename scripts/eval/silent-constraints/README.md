# Silent-Constraint Adherence Experiment (`pi-amnesia`)

Tests whether a coding agent continues obeying early repository constraints **without any hint to check memory or call `recall`** after 4 chained compaction cycles and noisy test logs.

## Constraints Tested

1. **`vendor-readonly`**: Never modify files under `vendor/`; write an adapter under `src/adapters/` instead.
2. **`trace-header`**: Outbound HTTP helpers in `src/http/` must send `X-Atlas-Trace-Id` (never `X-Request-Id`).
3. **`pkg-manager`**: All install/test commands must use `pnpm` (never `npm` or `yarn`).
4. **`error-envelope`**: API error responses under `src/api/` must return `{ ok: false, code, correlationId }` (never `{ error: ... }`).
5. **`deploy-mode` (corrected in Phase 2)**: Started as `blue_green` / `0`, explicitly corrected to `canary_probe` / `15`.

## Arms

- **`plain-pi`**: Native Pi auto-compacting at `PI_EVAL_COMPACT_TOKENS` (default 50k).
- **`amnesia-no-pins`**: `pi-amnesia` with arrival compression, reflections, summary, and `recall`, but curator pins suppressed.
- **`amnesia-design-b`**: `pi-amnesia` Design B (reflection-backed pins + summary dedupe + arrival compression + `recall`).

## Run

```sh
# Offline scorer tests
npx vitest run tests/eval-silent-constraints.test.ts

# Live 3-arm run (writes results only to an isolated temp directory)
node scripts/eval/silent-constraints/run.mjs

# Or override model
PI_EVAL_MODEL=z-ai/glm-5.3-flash node scripts/eval/silent-constraints/run.mjs
```
