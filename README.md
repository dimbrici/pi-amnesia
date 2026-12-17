# pi-amnesia

MemGPT-style memory for [pi](https://pi.dev). The agent can recover old tool output and conversation text by id or by searching the current session branch.

pi-amnesia is a fork of [pi-observational-memory](https://github.com/elpapi42/pi-observational-memory) (observer, reflector, dropper, compaction rendering) with the request guard from [yet-another-harness](https://github.com/dimbrici/yet-another-harness) folded in, plus reversible tool-output compression.

## How it works

| MemGPT tier     | pi-amnesia                                                                                                                             |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| Working context | Four persistent system-prompt blocks (`project`, `user`, `task`, and model-only `notes`) plus recent turns and compressed tool results |
| Compression     | Large output is compressed before the first model request. The session keeps the original.                                             |
| Recall storage  | Search the original session text with `query` or retrieve an entry by `id` with `lines`, `grep`, and `offset`.                         |
| Consolidation   | Observer, reflector with observation pruning, and background working-context curator                                                   |
| Backstop        | Pi compaction with a bounded summary from the memory ledger                                                                            |
| Safety net      | The request guard (off by default) for providers with a hard body size limit                                                           |

### Large tool results

Amnesia compresses eligible tool results before the model first sees them. The original remains in the session for `recall` by id or phrase. Subsequent requests replay the same compressed text, including after reload. Fresh `read` and `recall` results stay intact. Codemode scripts receive their nested results before Amnesia considers compressing the outer result.

Old sessions can still contain `[amnesia …]` eviction markers. The old between-run eviction cycle no longer creates new ones.

### Working-context blocks

Four bounded blocks ride inside pi 1.8's native `systemPromptOptions.sections` so durable session state stays in view across turns and compactions without shifting the prompt prefix unnecessarily:

| Block     | Section name      | Budget     | Editors                               |
| --------- | ----------------- | ---------- | ------------------------------------- |
| `project` | `amnesia_project` | 500 tokens | background curator and main model     |
| `user`    | `amnesia_user`    | 300 tokens | background curator and main model     |
| `task`    | `amnesia_task`    | 500 tokens | background curator and main model     |
| `notes`   | `amnesia_notes`   | 500 tokens | main model only (free-use scratchpad) |

- **Model wins.** The main model edits blocks directly via the `working_context` tool (`add`, `update`, `retire`). Lines added, updated, or retired by the main model are never overwritten or re-added by the curator, and `notes` is completely hidden from the curator.
- **Reflection-driven curator.** The curator runs in the background after Pi commits a compaction and is idle. A positive `reflectAfterTokens` keeps the older background reflector and curator cadence. It reads only the three managed blocks, their recent edit history, active post-supersession reflections, and `recall` hit counts — never raw turns.

## One recall tool

Use `recall` with `query` to find an exact phrase without an id. A query like `{"query":"E-409"}` searches original text on the current session branch, including entries before compaction and evicted tool output. It returns up to ten matching entry IDs and line numbers, newest entry first. Pass a hit's `id` and `lines` to read more.

`recall` also takes the following IDs.

| Id           | Where it comes from                     | Returns                                            |
| ------------ | --------------------------------------- | -------------------------------------------------- |
| 12 hex chars | compacted memory, `/amnesia:view`       | the observation or reflection with its evidence    |
| 8 hex chars  | a search result or `[amnesia …]` marker | original entry text (`lines`, `grep`, `offset`)    |
| 10 hex chars | a compression or request-guard marker   | the original tool text (`lines`, `grep`, `offset`) |

## Project archive

Use `archive_save` for durable knowledge you want available in a later session. Give the page a stable lowercase id, a title, and its complete Markdown body. Saving the same id replaces the page. Use `archive_search` with `query` to find matching pages, or with `id` and an optional `offset` to read one.

Pages and a generated `INDEX.md` live in `.pi/amnesia/archive/` under the Pi working directory. Search scopes itself to that directory. Treat the pages like project files when deciding what to store or commit. `recall` still searches the current session.

## Install

```bash
pi install git:github.com/dimbrici/pi-amnesia@build/dist
```

The `build/dist` branch is rebuilt automatically by CI on every push to `main` with a single bundled `dist/index.ts` for fast startup. Installing `git:github.com/dimbrici/pi-amnesia` without `@build/dist` also works directly from `src/index.ts`.

Remove `pi-observational-memory` first: both register a `recall` tool and compaction hooks. Ledger entries use the `amnesia.*` prefix (`amnesia.observations.recorded`, `amnesia.reflections.recorded`, `amnesia.reflections.superseded`, `amnesia.observations.dropped`, `amnesia.working_context.updated`, `amnesia.folded`).

Developed and tested against Pi 1.8.

## Settings

In `~/.pi/agent/settings.json` or `.pi/settings.json`, under `"pi-amnesia"`. The old `"observational-memory"` key is read when `"pi-amnesia"` is absent.

```json
{
	"pi-amnesia": {
		"arrivalCompressAfterTokens": 10000,
		"guardTargetChars": 0
	}
}
```

| Key                          | Default | Meaning                                                                                                                         |
| ---------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `arrivalCompressAfterTokens` | 10000   | Estimated text tokens above which to compress a new result. Set `0` to stop recording new plans.                                |
| `guardTargetChars`           | 0 (off) | Request guard target in serialized characters. `PI_REQUEST_GUARD_TARGET_CHARS` overrides it. Use 150000 for api.commandcode.ai. |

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
