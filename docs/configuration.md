# Configuration

This page documents the current V3 configuration for `pi-observational-memory`.

V3 keeps the existing `observational-memory` settings namespace, but the setting names changed. Old V2 keys are not aliases; they are ignored. If you are upgrading, read [Migrating from V2](#migrating-from-v2).

## Where settings live

Pi reads settings from:

1. Global settings: `~/.pi/agent/settings.json`
2. Project settings: `<project>/.pi/settings.json`
3. Environment override: `PI_AMNESIA_PASSIVE`

Project settings override global settings. `PI_AMNESIA_PASSIVE` overrides only `passive` when set to a recognized value.

All extension-owned settings live under:

```json
{
	"observational-memory": {}
}
```

The extension loads config once for its runtime. After changing settings, restart Pi or reload the extension so the new values are picked up.

## Full V3 example

```json
{
	"observational-memory": {
		"observeAfterTokens": 10000,
		"observerChunkMaxTokens": 60000,
		"compactAfterTokens": 81000,
		"observationsPoolMaxTokens": 20000,
		"observationsPoolTargetTokens": 10000,
		"agentMaxTurns": 16,
		"model": {
			"provider": "openrouter",
			"id": "google/gemma-4-31b-it",
			"thinking": "low"
		},
		"fallbackModel": {
			"provider": "opencode-go",
			"id": "deepseek-v4.1-flash",
			"thinking": "low"
		},
		"showWorkerNotifications": true,
		"passive": false,
		"debugLog": false
	}
}
```

You can omit everything. Defaults work for ordinary sessions, and if `model` is unset the memory workers use the current session model.

## Settings reference

| Setting                        |                       Type |                             Default | What it controls                                                                                                                                                                                                                      |
| ------------------------------ | -------------------------: | ----------------------------------: | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `observeAfterTokens`           |           positive integer |                             `10000` | Raw/source token threshold for observer runs.                                                                                                                                                                                         |
| `reflectAfterTokens`           |       non-negative integer |                                 `0` | Zero reflects at compaction. A positive threshold keeps the legacy background cadence.                                                                                                                                                |
| `observerChunkMaxTokens`       |           positive integer |              derived; minimum `256` | Maximum estimated tokens sent to one observer run. Unset: 20% of the resolved memory model's context window, or `60000` when unknown.                                                                                                 |
| `compactAfterTokens`           |           positive integer |                             `81000` | Estimated source-entry threshold for proactive auto-compaction, counted after the latest compaction boundary and only up to the observation frontier.                                                                                 |
| `compactionMaxRetainedTokens`  |           positive integer |                             derived | Maximum estimated source tokens the compaction hook may keep in context when it retains entries the observer has not reached yet. Unset: half of the active session model's context window, or `60000` when unknown.                  |
| `observationsPoolMaxTokens`    |           positive integer |                             `20000` | Visible observation pool reference budget and the basis for the default active pool target.                                                                                                                                           |
| `observationsPoolTargetTokens` | positive integer below max | half of `observationsPoolMaxTokens` | Folded active observation target used by reflector pruning.                                                                                                                                                                           |
| `agentMaxTurns`                |           positive integer |                                `16` | Shared nested-agent turn cap for observer, reflector, and curator.                                                                                                                                                                    |
| `agentMaxTokens`               |           positive integer |                             `32000` | Maximum output tokens requested for memory-agent loops. Clamped to the model's own `maxTokens` when available. Lower it for local servers with a modest context window.                                                               |
| `model`                        |                     object |                               unset | Optional model override for observer, reflector, and curator.                                                                                                                                                                         |
| `model.provider`               |                     string |                               unset | Provider name in Pi's model registry. Required when `model` is set.                                                                                                                                                                   |
| `model.id`                     |                     string |                               unset | Model id in Pi's model registry. Required when `model` is set.                                                                                                                                                                        |
| `model.thinking`               |                       enum |   unset; workers fall back to `low` | Optional reasoning/thinking level for memory workers.                                                                                                                                                                                 |
| `compactionSummaryMaxTokens`   |           positive integer |                             derived | Estimated token budget for the memory summary the compaction hook renders. Unset: one eighth of the session model's context window, or `8000` when unknown. Observations get at least half (newest first); reflections take the rest. |
| `compactionCatchUpMaxChunks`   |       non-negative integer |                                 `2` | Observer chunks the compaction hook may run synchronously to cover source entries the background observer has not reached before Pi's cut. `0` disables.                                                                              |
| `workerMemoryMaxTokens`        |           positive integer |                             derived | Estimated token budget for the prior memory each observer, reflector, and curator request carries. Unset: a quarter of the memory model's context window, or `16000` when unknown.                                                    |
| `consolidateWhenIdle`          |                    boolean |                             `false` | Run memory workers only while the agent is idle (launch from `agent_settled`, abort when a new agent run starts). For hosts where the session model and the memory model share one context budget.                                    |

| `fallbackModel` | object | unset | Optional model the memory workers fall back to when the primary memory model fails to resolve or a worker call errors. |
| `fallbackModel.provider` | string | unset | Provider name in Pi's model registry. Required when `fallbackModel` is set. |
| `fallbackModel.id` | string | unset | Model id in Pi's model registry. Required when `fallbackModel` is set. |
| `fallbackModel.thinking` | enum | unset; falls back to `model.thinking` then `low` | Optional reasoning/thinking level used when the fallback is active. |
| `showWorkerNotifications` | boolean | `true` | Shows routine observer, reflector, and curator progress notifications. |
| `passive` | boolean | `false` | Disables proactive background memory and auto-compaction triggers. |
| `debugLog` | boolean | `false` | Writes best-effort per-session extension debug events to Pi's agent directory. |

Valid `model.thinking` values are `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, and `max`.

Invalid values are ignored. Positive-integer settings must be finite integers greater than zero. `observationsPoolTargetTokens` must also be below `observationsPoolMaxTokens`; if omitted or invalid, it is derived as `Math.floor(observationsPoolMaxTokens / 2)`.

## `observeAfterTokens`

Default: `10000`.

The observer runs from Pi's `turn_end` hook. It counts raw/source tokens after the latest `amnesia.observations.recorded.data.coversUpToId` marker. When the count reaches `observeAfterTokens`, the observer receives source entries after that marker and may append a non-empty `amnesia.observations.recorded` ledger entry.

When Pi reports provider context usage, the observer is also due once the real context has grown by `observeAfterTokens` since the coverage marker (or since the latest compaction, when coverage is behind it). Either measure reaching the threshold launches the observer: the provider delta catches content the character heuristic undercounts, and the raw backlog keeps an observer that fell behind several compactions from starving on a small context window that Pi compacts every few thousand tokens.

Lower values create smaller chunks and more frequent model calls. Higher values reduce model-call frequency but let unobserved raw conversation accumulate longer. If the observer deliberately emits no observations, no ledger entry is written; the same range remains uncovered, and the observer retries after another `observeAfterTokens` of source tokens accumulate.

## `observerChunkMaxTokens`

Default: derived as 20% of the resolved memory model's context window, or `60000` when that window is unavailable.

This caps the source-addressed text sent to one observer run. Complete source entries are added oldest-first while they fit; remaining entries stay eligible for later runs. If the oldest entry alone exceeds the budget, the observer receives a clearly marked head/tail excerpt instead of an over-context request. The original session entry is not modified, and observations still cite its original source id so the source remains traceable in the session ledger.

Set an explicit value when a provider exposes a context window that differs from Pi's model metadata. Values below `256` are clamped to `256` so a chunk can always carry a complete source label, omission marker, and useful context. Keep room for the observer system prompt, prior observations/reflections, tool schemas, and output; setting this equal to the full model window will usually fail.

## `reflectAfterTokens`

Default: `0`. Reflect when Pi compacts, after observation catch-up and before rendering the summary. Positive values keep the legacy background cadence described below. An explicit zero overrides a positive global threshold.

The reflector uses this source-token threshold. Reflector progress counts source entries between the latest `amnesia.reflections.recorded.data.coversUpToId` marker and the latest observation coverage marker — material the observer has already turned into observations. Source the observer has not reached yet does not count, so an observer draining a large backlog in small chunks does not trigger a reflector pass after every chunk. When Pi reports provider context usage, real context growth of `reflectAfterTokens` since the marker also makes the reflector due.

Lower values distill reflections more often and create more opportunities to prune covered observations. Higher values reduce reflector calls.

## `compactAfterTokens`

Default: `81000`.

The auto-compaction trigger runs from Pi's `agent_settled` hook, after retries, automatic compaction, and queued continuation finish. It counts estimated source-entry tokens after the latest compaction boundary **that observation coverage has already reached** — the span a compaction can fold into memory. The count starts at `firstKeptEntryId` when Pi provides that boundary, so retained source entries remain part of the metric, and it stops at the latest observer coverage marker. Memory ledger entries and compaction metadata contribute zero. If the count reaches `compactAfterTokens`, the extension defers with `setTimeout(0)`, checks that Pi is idle, re-checks the same metric, and calls `ctx.compact()`. Pi's provider context usage is not used for this threshold.

Source entries the observer has not reached yet never count toward this threshold, so a session whose observer is slower than the conversation waits for coverage instead of compacting away unobserved context. Without any observation coverage, proactive compaction does not fire at all; Pi's own threshold compaction remains in charge.

That backstop only exists while Pi's own automatic compaction is on. When Pi's `compaction.enabled` is `false` (read from the same `settings.json` files), the trigger counts raw source tokens after the boundary instead, as before this change, so a stalled observer cannot leave context growing unchecked. The compaction hook still protects the unobserved entries (catch-up, retention, or delegation to Pi's native summarizer). `/amnesia:status` labels the metric accordingly: "observed" or "estimated" source tokens.

This trigger does not wait for observer, reflector, or curator work. Actual compaction summary creation happens later in `session_before_compact`. A non-empty V3 projection is rendered deterministically and model-free; an empty projection delegates to Pi's native summarizer so prior context is not replaced by an empty summary.

Pi's own window-pressure compaction and manual compaction can still happen independently of this proactive trigger. See [`compactionMaxRetainedTokens`](#compactionmaxretainedtokens) for how the hook protects unobserved context in those cases.

## `compactionMaxRetainedTokens`

Default: derived — `floor(contextWindow * 0.5)` of the active session model, or `60000` when the context window is unknown.

Pi picks the retention boundary (`firstKeptEntryId`) from its own `keepRecentTokens` budget without knowing how far the observer has progressed. When the observer is behind that boundary, every source entry between the observation frontier and Pi's cut would be discarded with no observation describing it. In `session_before_compact` the hook therefore checks for such a gap and, when it finds one:

1. Moves the retention boundary back to the nearest valid cut point at or before the first unobserved entry (that entry itself, or the assistant message whose tool result it is), so those entries stay in context until the observer reaches them. All recorded observations are folded into the summary; a retained entry that already has an observation is redundant, never lost.
2. Checks that the estimated source tokens kept this way, plus the rendered memory summary that replaces the folded range, stay within `compactionMaxRetainedTokens`. If they would exceed it, or if the moved boundary would free nothing, or if the compaction is Pi's context-overflow recovery, the hook declines ownership instead and Pi's native summarizer summarizes the pre-cut context. Keep this budget below Pi's own compaction threshold (`contextWindow - reserveTokens`), otherwise Pi compacts again immediately after a hook-owned compaction.

Set this explicitly when the session model advertises a context window that is much larger than the range it can attend to, or when Pi's `reserveTokens` leaves less than half the window for retained context.

## `observationsPoolMaxTokens`

Default: `20000`.

This is the reference budget for the visible observation pool shown in status. It also sets the default and upper limit for `observationsPoolTargetTokens`. Each Amnesia-owned compaction folds all ledger changes through its coverage boundary.

## `observationsPoolTargetTokens`

Default: half of `observationsPoolMaxTokens`.

This is the token target for the folded active observation pool. Above the target, the reflector can propose observation ids to drop alongside new reflections. The extension converts the token excess to an approximate count using average active observation size. The reflector may propose fewer drops or none.

The extension writes drops only after recording new reflections and supersessions. An active observation is eligible when a surviving reflection supports it through the same coverage marker. The tombstone removes it from active memory while preserving the original observation for recall.

## `agentMaxTurns`

Default: `16`.

This is the shared nested-agent turn cap for the observer, reflector, and curator. A turn is one assistant/model response cycle inside Pi's agent loop. The cap is not a token budget and not a literal tool-call counter.

Use lower values to bound background memory-worker cost. Too low can reduce observation coverage or reflection/drop quality.

## `agentMaxTokens`

Default: `32000`.

This is the maximum number of output tokens the extension requests for each memory-agent loop (observer, reflector, curator). It is always clamped to the model's own `maxTokens` when the model advertises one.

Lower it when the memory model is a local server with a modest context window (for example, a llama.cpp server with a 64K slot). Slot KV is shared between the main session's retained cache and concurrent sub-agent requests, so a request whose combined input and response budget exceeds the window fails with `500 "Context size has been exceeded."` and the affected memory run aborts. Pairing a smaller `agentMaxTokens` (e.g. `8192`) with a low `observerChunkMaxTokens` keeps sub-agent requests inside the window.

## `model`

Default: unset, meaning memory workers use the session model.

Set `model` when you want the observer, reflector, and curator to use a cheaper or faster model than the main coding agent:

```json
{
	"observational-memory": {
		"model": {
			"provider": "openrouter",
			"id": "google/gemma-4-31b-it",
			"thinking": "low"
		}
	}
}
```

`provider` and `id` must both be non-empty strings. `thinking` is optional. If the configured model cannot be resolved, the runtime attempts to fall back to the current session model and notifies once. Memory workers accept either an API key or OAuth-style auth headers (e.g. `Authorization: Bearer …`), so OAuth-authenticated providers work without an API key. If no usable model or credentials are available, the relevant background worker skips/fails safely rather than inventing memory.

Workers stream through Pi's composed provider runtime, not `@earendil-works/pi-ai/compat` alone. Session models whose `api` id comes from `pi.registerProvider` (`cursor-sdk`, CLIProxyAPI, commandcode, and other custom APIs) work without a second built-in provider. `model` remains optional: set it only when you want cheaper/faster workers than the coding agent. Leaving it unset is the Cursor-only setup.

## `compactionSummaryMaxTokens`

Default: derived — `floor(contextWindow / 8)` of the active session model, or `8000` when the context window is unknown.

The rendered memory summary replaces the compacted range in context, so its size decides how much room is left before Pi's next compaction. Without a budget it grows with the ledger: on a long session it reached 17k tokens on a 64k window, more than the context it replaced. The hook reserves at least half of the budget for the newest observations (the chronological record), gives reflections the rest (newest first), lets each side reclaim what the other leaves unused, and ends the summary with a line stating how many older records were omitted. A record too large for the remaining budget is skipped rather than ending the selection, so a long newest record does not hide shorter older ones. If no record fits at all, the hook declines ownership and Pi's native summarizer runs, instead of writing a summary with instructions and no facts. Omitted records stay in the session ledger, count toward the full memory in `/amnesia:status`, and are shown by `/amnesia:view full`.

## `compactionCatchUpMaxChunks`

Default: `2`. Set `0` to disable.

When the background observer is behind Pi's proposed cut, the hook used to either retain the unobserved tail or delegate the whole range to Pi's native summarizer. Both cost headroom: retaining keeps raw source in context, and a native summary is prose that Pi rewrites and grows on every compaction (12k tokens after a hundred rounds on a local model) and that can hit the model's output cap. Instead, when observation coverage exists, the hook now observes the gap synchronously, up to this many observer chunks, appending coverage for each recorded chunk, and then re-resolves the cut, usually landing on Pi's proposed boundary with a bounded summary.

This runs inside `session_before_compact`, where Pi waits for the hook and no session request is in flight, so the memory model does not compete with the session even when both share one server. A chunk that records nothing, fails, or is aborted stops the catch-up; the remaining gap is retained or delegated as before, and nothing is appended for a failed chunk. Catch-up reads from the global observation frontier, not from the start of the retained range: a coverage marker claims every source entry before it, so unread source between the frontier and an earlier compaction boundary is included in the catch-up input rather than silently marked as observed. Catch-up is skipped while a background consolidation run is in flight and when the ledger has no observation coverage at all, so an empty memory still delegates to Pi's native summarizer without a model call.

## `workerMemoryMaxTokens`

Default: derived — `floor(contextWindow / 4)` of the resolved memory model, or `16000` when the context window is unknown.

Workers receive a bounded slice of prior memory. Observations get at least half the budget when both pools are present, with each side reclaiming space the other leaves unused. The reflector prioritizes relevant reflections and recent observations. When pruning is enabled, it reserves some observation space for older covered records and prioritizes their supporting reflections after related matches.

## `consolidateWhenIdle`

Default: `false`.

By default the observer, reflector, and curator launch from Pi's `agent_start` and `turn_end` hooks, so they run concurrently with the session's own model calls. That is fine when the memory model has its own capacity. It breaks down when both share one context budget, such as a single local llama.cpp server whose slots draw from one KV pool: a worker request carrying the whole memory plus its output reservation, arriving while the session's request is in flight, exceeds the pool and one side fails with a context-size error — sometimes the session's turn.

With `consolidateWhenIdle: true`:

- Workers launch only from `agent_settled`, after the agent has finished a run and Pi is idle, so their requests never overlap the session's.
- When a new agent run starts while a worker is still running, the run is aborted. Coverage markers are appended only on success, so an aborted run leaves the ledger untouched and retries after the next settled event.
- Proactive compaction is evaluated after the idle run finishes, so it is not starved by memory work sharing the same settled event.

The trade-off is that during a long autonomous tool loop the observer does not advance; the compaction hook still protects unobserved context by retaining it or delegating to Pi's native summarizer (see [`compactionMaxRetainedTokens`](#compactionmaxretainedtokens)). Memory catches up while you type.

## `fallbackModel`

Default: unset, meaning there is no fallback and a failed memory model behaves exactly as before (the worker skips or fails safely).

Set `fallbackModel` to give the memory workers a second model when the primary one is unavailable:

```json
{
	"observational-memory": {
		"model": {
			"provider": "anthropic",
			"id": "claude-haiku-4-5-20251001",
			"thinking": "low"
		},
		"fallbackModel": {
			"provider": "opencode-go",
			"id": "deepseek-v4.1-flash",
			"thinking": "low"
		}
	}
}
```

The fallback is tried in two places:

1. **Resolution.** When the primary memory model cannot be resolved — not in Pi's registry, or carrying no usable API key/auth headers — the fallback is resolved and used. The notification names both the primary failure and the fallback that took over.
2. **Runtime.** When a worker stage (observer, reflector, or curator) errors during its model call, that one stage is retried once with the fallback model. The retry is per-stage and per-pass; a successful retry is logged and notified.

Once the fallback resolves, it is reused for the rest of the consolidation pass, so later stages do not re-pay a known-broken primary. If the primary model itself resolved through the fallback, no further runtime retry is attempted for that pass.

If the fallback advertises a smaller context window than the primary, the observer chunk is capped to the smaller window before the run, so a fallback retry is never handed a prompt sized only for a larger primary. `fallbackModel.thinking`, when set, is the thinking level used for the fallback call.

`provider` and `id` must both be non-empty strings, exactly as for `model`. A `fallbackModel` identical to the effective primary memory model — the configured `model` when it resolves, otherwise the session model — is rejected as a misconfiguration. A fallback that also fails leaves the existing skip/fail-safe behavior intact: no memory is invented, coverage does not advance, and the failure is surfaced (worker failure notification, `/amnesia:status`, debug log).

## `showWorkerNotifications`

Default: `true`.

When `false`, the extension hides routine observer, reflector, and curator progress notifications (including deliberate-empty observer info messages). Model fallback/unavailability, worker failures (including observer stream errors), compaction notifications, and explicit `/amnesia:*` command output remain visible.

## `arrivalCompressAfterTokens`

Defaults to `10000` estimated text tokens per new tool result. Set `0` to stop recording new compression plans. Passive mode also skips new plans. Previously recorded plans continue to replay so changing the setting leaves existing prompt bytes stable.

Fresh file reads, recall results, and Codemode output from an incomplete nested trace or a nested read are exempt. Existing `evict*` settings no longer schedule new between-run edits. Existing session edits and their recall markers remain readable. The request guard still handles explicitly configured provider limits.

## `memoryPressureRatio`

Defaults to `0.75`. Once estimated progress reaches this fraction of the proactive compaction threshold, the next run gets a short note to preserve any active goals or unresolved decisions in `working_context`. This uses the same progress estimate and model-specific threshold as the proactive compaction trigger. Set `0` to disable the note. Passive mode disables it too.

Amnesia appends the note to the current branch once per compaction cycle. It uses the next run you already start. A large result or Pi's native compaction can cross its limit between runs before the warning has a chance to appear.

## `passive`

Default: `false`.

When `true`, the extension does not proactively run the memory workers or auto-compaction trigger. Manual/Pi compaction hooks, `/amnesia:status`, `/amnesia:view`, and `recall` remain available.

Environment override:

```bash
PI_AMNESIA_PASSIVE=true pi
```

Truthy values: `1`, `true`, `yes`, `on`.

Falsy values: `0`, `false`, `no`, `off`.

Unrecognized values are ignored.

## `debugLog`

Default: `false`.

When enabled, the extension writes best-effort NDJSON debug events under Pi's agent directory. Normal Pi sessions write to a per-session file:

```txt
pi-amnesia/debug/<session-id>.ndjson
```

Contexts without a usable session id fall back to the legacy global file:

```txt
pi-amnesia/debug.ndjson
```

Each row includes event metadata such as `sessionId`, `sessionFile`, `runId`, `cwd`, and event-specific `data`. `runId` identifies one consolidation pipeline inside a session file, so you can filter a session log to a single observer/reflector/curator pass.

Use the reflector events to see whether a pass wrote any new reflections or appended observation drops:

```bash
grep '"event":"reflector' ~/.pi/agent/pi-amnesia/debug/<session-id>.ndjson | tail -n 50
```

`reflector.result` reports the reflection outcome. `reflector.drops` reports proposal and append counts after checking coverage and the pool cap.

Debug logs are opt-in local debugging artifacts. By default, diagnostic events should record aggregate counts, token totals, ids, file paths, errors, and project details rather than observation/reflection content, prompts, model responses, or raw model-proposed drop ids. Treat debug files as sensitive local artifacts.

Debug-log write failures do not change memory behavior.

## Migrating from V2

V3 is not backwards compatible with V2 settings. Old keys are silently ignored and do not act as aliases.

| V2 setting                   | V3 setting                                                                               | Migration note                                                                                                                                                                      |
| ---------------------------- | ---------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `observationThresholdTokens` | `observeAfterTokens`                                                                     | Rename. Same rough observer-cadence role.                                                                                                                                           |
| `compactionThresholdTokens`  | `compactAfterTokens`                                                                     | Rename. Same rough proactive-compaction role.                                                                                                                                       |
| `reflectionThresholdTokens`  | `reflectAfterTokens`, `observationsPoolMaxTokens`, and/or `observationsPoolTargetTokens` | Split. Use `reflectAfterTokens` for reflector cadence, `observationsPoolMaxTokens` for the visible pool reference budget, and `observationsPoolTargetTokens` for reflector pruning. |
| `compactionModel`            | `model`                                                                                  | Move `{ provider, id }` under `model`.                                                                                                                                              |
| `thinkingLevel`              | `model.thinking`                                                                         | Move under `model`.                                                                                                                                                                 |
| `observerMaxTurnsPerRun`     | `agentMaxTurns`                                                                          | Replace with one shared cap.                                                                                                                                                        |
| `reflectorMaxTurnsPerPass`   | `agentMaxTurns`                                                                          | Replace with one shared cap.                                                                                                                                                        |
| `prunerMaxTurnsPerPass`      | `agentMaxTurns`                                                                          | Use the shared memory-worker turn cap.                                                                                                                                              |
| `compactionMaxToolCalls`     | none                                                                                     | Remove. No V3 replacement.                                                                                                                                                          |
| `passive`                    | `passive`                                                                                | Keep if desired.                                                                                                                                                                    |
| `debugLog`                   | `debugLog`                                                                               | Keep if desired.                                                                                                                                                                    |

Old V2 memory entries and old V2 compaction details are ignored by V3. Start a new clean Pi session after upgrading to V3 so old visible summaries and old memory formats do not confuse the transition.

## Tuning recipes

### Lower background cost

```json
{
	"observational-memory": {
		"observeAfterTokens": 20000,
		"reflectAfterTokens": 50000,
		"agentMaxTurns": 8,
		"model": { "provider": "openrouter", "id": "a-cheaper-model", "thinking": "off" }
	}
}
```

Tradeoff: fewer background model calls, but memory updates lag longer, observation chunks are larger, and reflection/drop cleanup happens less often.

### More responsive memory

```json
{
	"observational-memory": {
		"observeAfterTokens": 750,
		"reflectAfterTokens": 3000,
		"agentMaxTurns": 16,
		"model": { "provider": "openrouter", "id": "a-fast-model", "thinking": "low" }
	}
}
```

Tradeoff: more background model calls.

### Disable proactive work temporarily

```json
{
	"observational-memory": {
		"passive": true
	}
}
```

Or for one shell:

```bash
PI_AMNESIA_PASSIVE=1 pi
```

## See also

- [concepts.md](concepts.md) — vocabulary and mental model.
- [how-it-works.md](how-it-works.md) — lifecycle and data shapes.
- [../README.md](../README.md) — quick start and V2 migration summary.
