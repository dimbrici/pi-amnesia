# Project agent memory

This file is the project's committed home for project-intrinsic agent knowledge: build, test, release, architecture, and sharp-edge notes that should travel with the code.

- Add durable project-specific notes here as they are discovered through real work.

## Model auth (OAuth vs API key)

`src/runtime.ts` `resolveModel` must accept auth that carries EITHER an `apiKey` OR non-empty
`headers` (e.g. `Authorization: Bearer …`). Pi's OAuth providers (kimi-coding, xai, openai-codex,
anthropic OAuth, …) return headers-only auth from `getApiKeyAndHeaders`, and pi-ai providers treat a
caller-supplied `Authorization` header as a substitute apiKey. The acceptance rule mirrors pi's own
`AgentSession._getRequiredRequestAuth` (`result.auth.apiKey || result.auth.headers`). Do not
re-introduce a hard `apiKey` requirement — it breaks compaction/consolidation for every OAuth model.
Tests: `npm test` (vitest); typecheck: `npm run typecheck`.

## Fallback model (`fallbackModel`)

`config.fallbackModel` is a second memory-worker model. It is tried in two places, both in
`src/runtime.ts` + `src/hooks/consolidation-trigger.ts`:

- Resolution (`Runtime.resolveModel` → `resolveFallbackModel`): used when the primary memory model
  (config `model`, else session model) is missing from the registry or has no usable auth.
- Runtime (`runStageWithFallback`): a worker stage that throws is retried once with the fallback.

`makeModelResolver` caches the fallback for the rest of the pass once it resolves, and a stage whose
result already carries `fallbackUsed: true` is never retried again. Keep `resolveCandidate` as the
single place that applies Pi's auth acceptance rule — both the primary and fallback paths must share
it. Do not make the fallback mandatory: with none configured, the previous skip/fail-safe behavior
must be byte-for-byte unchanged (covered by `tests/runtime.test.ts` and `tests/consolidation-trigger.test.ts`).

## Prebuilt extension entry

`dist/` is git-ignored on `main` (`package.json` points `pi.extensions` at `./src/index.ts` so local
checkouts and bare git installs work without a build step). `.github/workflows/build-dist.yml` runs
`scripts/prepare-dist.mjs --out` on pushes to `main` to publish the prebuilt `dist/index.ts` module
to the `build/dist` branch (`pi install git:github.com/dimbrici/pi-amnesia@build/dist`), and
`.github/workflows/npm-publish.yml` runs `scripts/prepare-dist.mjs --in-place` before `npm pack`.
Keep the output's `.ts` extension and the host packages external — `scripts/build.js` explains why.

## Reflector pruning

With `reflectAfterTokens: 0`, reflect, prune covered observations, and curate working-context blocks (`project`, `user`, `task`) in one reflector pass inside `session_before_compact`. Positive thresholds keep the legacy background cadence and its correction-only pre-compaction gate.

Append reflections and supersessions before tombstones. Each proposed drop needs an active covering reflection visible through the drop's `coversUpToId` and still active at the branch tip. A partial stream may record reflections but never drops. The legacy correction-only pass runs without pruning. Pi 1.8 persists system-prompt patches as `type: "message"` with `role: "system"`; keep them excluded in `isSourceEntry` and `src/serialize.ts`.

## Pi session teardown

Pi's runtime emits `session_shutdown` before invalidation, but Pi 1.8's SDK `AgentSession.dispose()` can
invalidate the context directly. Guard detached consolidation continuations and deferred compaction
with the live context check in `src/hooks/session-context.ts`. Shutdown also aborts the active worker.

## Session recall search

`recall({ query })` searches original text from `getBranch()`, including raw ancestors before compaction and
eviction. Use the same text and line boundaries as entry-id recall so every hit opens at the reported line.
Keep earlier recall tool outputs out of search to avoid recursively returning excerpts as evidence.

## Commits and hooks

Name every working branch `<type>/<slug>`, using the Conventional Commit type of the change and a
short lowercase task name, such as `feat/session-recall-search` or `fix/idle-session-teardown`.
Create it with `npm run branch -- <type>/<slug>`. Rename any tool-generated branch before the first
commit or push. This project naming rule overrides a tool's default branch prefix.

Flowtils owns the shared branch and attribution guards and their tests. Pin the same Flowtils commit
in `.pre-commit-config.yaml` and `.github/workflows/pr-text.yml`; do not copy its scripts here.
`npm install` invokes the imported hook installer, including full-ref push validation. Install
pre-commit first; `CONTRIBUTING.md` has setup and the project-specific checks.

## Tool output compression and legacy edits

Arrival plans (`amnesia.output.compressed`) persist before the original tool result. Replay the plan only on its matching result in the outgoing `context`, including after reload and config changes. The observer and recall read the original branch. Do not use the legacy `AMNESIA_PREFIX` for arrival markers: `src/guard/after-edits.ts` uses it to strip thinking invalidated by edits to previously sent bytes.

Pi 1.8 keeps Codemode's outer result and bounded nested-call metadata. Nested results reach Codemode directly and never become transcript messages. Keep detectable fresh reads and recall results intact. Pi exposes no reliable cold-cache signal, so do not restore automatic mid-session edits using elapsed time. Existing `context_edit` entries still project in Pi and retain their 8-character recall path. Arrival and guard markers use 10-character text IDs.

## Maintaining this file

Keep this file for knowledge useful to almost every future agent session in this project.
Do not repeat what the codebase already shows; point to the authoritative file or command instead.
Prefer rewriting or pruning existing entries over appending new ones.
When updating this file, preserve this bar for all agents and keep entries concise.

<!-- opm:managed:start -->
- The user prefers narrow fixes that preserve unrelated improvements. For ambiguous semantics, the user wants options and tradeoffs first, then autonomous implementation, validation, and a focused pull request.
- Compaction, consolidation, and memory storage use separate token domains. `compactAfterTokens` measures estimated source entries after the compaction boundary, while observation and reflection scheduling can use provider deltas. Pool, serialized-input, stored-memory, and output limits use local estimates. Changes to token accounting must align the trigger, status, documentation, and tests. The diagnostic runbook is `.pi/skills/diagnose-compaction-trigger`.
- Pi exposes aggregate active-context usage, not exact token attribution for an entry or entry-ID range. Its exported range-capable estimator uses a character heuristic, so provider context cannot replace raw-entry counting without changing semantics.
- Pi context pressure and compactable history are separate conditions. Extension-requested `ctx.compact()` can fail before `session_before_compact` when Pi finds no removable range, while Pi-native compaction handles this path separately.
- `firstKeptEntryId` is a retention boundary, not a zero-progress boundary. Retained source entries can already exceed `compactAfterTokens`, so cadence changes must test consecutive post-success turns and distinguish successful repetition from failed-attempt backoff.
- Compaction must never discard source entries observation coverage has not reached. The proactive trigger counts observed tokens only (`observedTokensSinceLastCompaction`), and `session_before_compact` either moves `firstKeptEntryId` back to the turn containing the first unobserved entry (folding through the coverage marker, within `compactionMaxRetainedTokens`) or declines ownership so Pi's native summarizer runs. Pi honors an extension-supplied `firstKeptEntryId`; keep it on a valid cut point (user/assistant message, never a tool result) so no tool result is orphaned. Observer/reflector due-checks take the larger of the raw uncovered backlog and the provider delta: the delta alone starves coverage that fell behind a compaction.
- `consolidateWhenIdle` moves worker launches to `agent_settled` and aborts in-flight runs on `agent_start` via `runtime.consolidationAbortController`; stages must check `wasAborted` before recording errors or notifying, and `maybeTriggerCompaction` runs after the idle run so compaction is not starved.
- Compaction summary size is budgeted (`renderSummaryWithBudget`, `compactionSummaryMaxTokens`); `details` still carry the full projection. Before retaining/delegating, the hook runs the observer synchronously on the unobserved gap (`compaction-catch-up.ts`, `compactionCatchUpMaxChunks`) only when coverage exists and no background consolidation is in flight; it appends coverage per recorded chunk and re-resolves the cut from a fresh `getBranch()`.
- A moved cut has two boundaries: retention (`firstKeptEntryId`, persisted by Pi) and fold (`details.foldThroughEntryId`). `latestFullFoldBoundaryId` must use the fold boundary, or a later compaction re-applies a different set of drops/reflections. Coverage markers are positional claims: any worker that appends one must have read every source entry after the previous marker.
<!-- opm:managed:end -->
