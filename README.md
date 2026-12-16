# pi-amnesia

MemGPT-style memory for [pi](https://pi.dev). The agent can recover old tool output and conversation text by id or by searching the current session branch.

pi-amnesia is a fork of [pi-observational-memory](https://github.com/elpapi42/pi-observational-memory) (observer, reflector, dropper, compaction rendering) with the request guard from [yet-another-harness](https://github.com/dimbrici/yet-another-harness) folded in, plus one new piece: **eviction**.

## How it works

| MemGPT tier     | pi-amnesia                                                                                                                                                 |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Working context | Four persistent system-prompt blocks (`project`, `user`, `task`, and model-only `notes`) plus recent turns and eviction markers                            |
| Eviction        | Between agent runs, observed tool output is replaced in context by an `[amnesia …]` marker (a pi `context_edit` entry). The session file is never changed. |
| Recall storage  | Search the original session text with `query` or retrieve an entry by `id` with `lines`, `grep`, and `offset`.                                             |
| Consolidation   | Observer, reflector with observation pruning, and background working-context curator                                                                       |
| Backstop        | Compaction, counted on what is still in context, so eviction keeps sessions under it                                                                       |
| Safety net      | The request guard (off by default) for providers with a hard body size limit                                                                               |

An evicted tool result looks like this to the model:

```text
[amnesia read output evicted: 412 lines, 18233 chars · recall id=3f9a1c2e]
What it showed:
- [a1b2c3d4e5f6] src/parser.ts exports parse(); it throws on empty input
Also covered by: 0c9d8e7f6a5b
```

### Eviction rules

- **Only observed output.** An entry is evictable only behind the observer's coverage marker, so whatever it showed already lives in an observation.
- **Only tool results.** Replacing an assistant entry would drop its tool calls and orphan their results. User messages are never evicted.
- **Only between runs.** Edits are appended at `agent_before_settle`, so no signed thinking of a running turn depends on the bytes they change. Signed thinking in finished turns after the first marker is stripped from requests, deterministically.
- **Watermarks.** Nothing happens until in-context source passes `evictAboveTokens`; then the oldest large outputs go, in one batch, down to `evictTargetTokens`. The prompt prefix changes in rare jumps, so the cache holds.
- **Never revisited.** An entry that already has an edit is left alone, and the newest `evictProtectTurns` user turns are never touched.

### Working-context blocks

Four bounded blocks ride inside pi 1.8's native `systemPromptOptions.sections` so durable session state stays in view across turns and compactions without shifting the prompt prefix unnecessarily:

| Block     | Section name      | Budget     | Editors                               |
| --------- | ----------------- | ---------- | ------------------------------------- |
| `project` | `amnesia_project` | 500 tokens | background curator and main model     |
| `user`    | `amnesia_user`    | 300 tokens | background curator and main model     |
| `task`    | `amnesia_task`    | 500 tokens | background curator and main model     |
| `notes`   | `amnesia_notes`   | 500 tokens | main model only (free-use scratchpad) |

- **Model wins.** The main model edits blocks directly via the `working_context` tool (`add`, `update`, `retire`). Lines added, updated, or retired by the main model are never overwritten or re-added by the curator, and `notes` is completely hidden from the curator.
- **Reflection-driven curator.** The background curator runs right after the reflector persists new reflections or supersessions. It reads only the three managed blocks, their recent edit history, active post-supersession reflections, and `recall` hit counts — never raw turns.

## One recall tool

Use `recall` with `query` to find an exact phrase without an id. A query like `{"query":"E-409"}` searches original text on the current session branch, including entries before compaction and evicted tool output. It returns up to ten matching entry IDs and line numbers, newest entry first. Pass a hit's `id` and `lines` to read more.

`recall` also takes the following IDs.

| Id           | Where it comes from                     | Returns                                            |
| ------------ | --------------------------------------- | -------------------------------------------------- |
| 12 hex chars | compacted memory, `/amnesia:view`       | the observation or reflection with its evidence    |
| 8 hex chars  | a search result or `[amnesia …]` marker | original entry text (`lines`, `grep`, `offset`)    |
| 10 hex chars | a request-guard marker                  | the text the guard cut (`lines`, `grep`, `offset`) |

## Project archive

Use `archive_save` for durable knowledge you want available in a later session. Give the page a stable lowercase id, a title, and its complete Markdown body. Saving the same id replaces the page. Use `archive_search` with `query` to find matching pages, or with `id` and an optional `offset` to read one.

Pages and a generated `INDEX.md` live in `.pi/amnesia/archive/` under the Pi working directory. Search scopes itself to that directory. Treat the pages like project files when deciding what to store or commit. `recall` still searches the current session.

## Install

```bash
pi install git:github.com/dimbrici/pi-amnesia@build/dist
```

The `build/dist` branch is rebuilt automatically by CI on every push to `main` with a single bundled `dist/index.ts` for fast startup. Installing `git:github.com/dimbrici/pi-amnesia` without `@build/dist` also works directly from `src/index.ts`.

Remove `pi-observational-memory` first: both register a `recall` tool and compaction hooks. Ledger entries use the `amnesia.*` prefix (`amnesia.observations.recorded`, `amnesia.reflections.recorded`, `amnesia.reflections.superseded`, `amnesia.observations.dropped`, `amnesia.working_context.updated`, `amnesia.folded`).

Requires pi 0.87 or newer (`context_edit` entries and the `agent_before_settle` boundary); developed and tested against pi 1.8.

## Settings

In `~/.pi/agent/settings.json` or `.pi/settings.json`, under `"pi-amnesia"`. The old `"observational-memory"` key is read when `"pi-amnesia"` is absent.

```json
{
	"pi-amnesia": {
		"evict": true,
		"evictAboveTokens": 60000,
		"evictTargetTokens": 45000,
		"evictMinTokens": 500,
		"evictProtectTurns": 2,
		"guardTargetChars": 0
	}
}
```

| Key                 | Default | Meaning                                                                                                                         |
| ------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `evict`             | `true`  | Turn eviction on or off                                                                                                         |
| `evictAboveTokens`  | 60000   | High watermark (estimated in-context source tokens)                                                                             |
| `evictTargetTokens` | 45000   | Low watermark; must be below the high one                                                                                       |
| `evictMinTokens`    | 500     | Tool results smaller than this stay                                                                                             |
| `evictProtectTurns` | 2       | Newest user turns never evicted                                                                                                 |
| `guardTargetChars`  | 0 (off) | Request guard target in serialized characters. `PI_REQUEST_GUARD_TARGET_CHARS` overrides it. Use 150000 for api.commandcode.ai. |

See [configuration](docs/configuration.md) for memory settings such as `observeAfterTokens`, `reflectAfterTokens`, `compactAfterTokens`, pool budgets, and model selection. `PI_AMNESIA_PASSIVE` replaces `PI_OBSERVATIONAL_MEMORY_PASSIVE` (both are read).

Commands: `/amnesia:view [full]`, `/amnesia:status`.

## Development

```bash
npm install
npm test          # vitest
npm run typecheck
npm run build     # build local dist/index.ts (ignored by git; CI publishes it to build/dist)
```

The guard under `src/guard/` is ported as-is from yet-another-harness and is not typed yet (`// @ts-nocheck`); its behaviour is pinned by `tests/guard-*.test.ts`.

## License

MIT. © dimbrici (pi-amnesia) and the pi-observational-memory contributors; see [LICENSE](LICENSE).
