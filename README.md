# pi-amnesia

MemGPT-style memory for [pi](https://pi.dev). The agent can recover old tool output and conversation text by id or by searching the current session branch.

pi-amnesia is a fork of [pi-observational-memory](https://github.com/elpapi42/pi-observational-memory) (observer, reflector, compaction rendering) with reversible arrival compression, working-context blocks, and a project archive.

## How it works

| MemGPT tier     | pi-amnesia                                                                                                                                     |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Working context | Four persistent system-prompt blocks (`project`, `user`, `task`, and model-only `notes`) plus recent turns and compressed tool results         |
| Compression     | Large output is compressed before the first model request (failed results stay intact up to 4× the threshold). The session keeps the original. |
| Recall storage  | Search the original session text with `query` or retrieve an entry by `id` with `lines`, `grep`, and `offset`.                                 |
| Consolidation   | Background observer plus a reflector that prunes covered observations and curates working-context blocks in one pass                           |
| Backstop        | Pi compaction with a bounded summary from the memory ledger and a proactive memory-pressure warning                                            |
| Project archive | Durable Markdown pages under `.pi/amnesia/archive/` searchable across sessions                                                                 |

### Large tool results

Amnesia compresses eligible tool results before the model first sees them. The original remains in the session for `recall` by id or phrase. Subsequent requests replay the same compressed text, including after reload. Fresh `read` and `recall` results stay intact. Codemode scripts receive their nested results before Amnesia considers compressing the outer result.

Old sessions can still contain `[amnesia …]` eviction markers. The old between-run eviction cycle no longer creates new ones.

### Working-context blocks

Four bounded blocks ride inside pi 1.8's native `systemPromptOptions.sections` so durable session state stays in view across turns and compactions without shifting the prompt prefix unnecessarily:

| Block     | Section name      | Budget     | Editors                                                            |
| --------- | ----------------- | ---------- | ------------------------------------------------------------------ |
| `project` | `amnesia_project` | 500 tokens | reflector pins (`add`/`update`/`retire`); main model `retire` only |
| `user`    | `amnesia_user`    | 300 tokens | reflector pins (`add`/`update`/`retire`); main model `retire` only |
| `task`    | `amnesia_task`    | 500 tokens | reflector pins (`add`/`update`/`retire`); main model `retire` only |
| `notes`   | `amnesia_notes`   | 500 tokens | main model only (`add`, `update`, `retire` scratchpad)             |

- **Single-writer ownership.** The reflector owns `add`/`update` on `project`, `user`, and `task` so settled rules never duplicate or drift against foreground paraphrases. The main model can `retire` any incorrect pin on those managed blocks via `working_context` (retirements take precedence over the reflector) and has full `add`/`update`/`retire` ownership of `notes` (which is hidden from the reflector).
- **Reflector-driven pins (pointers, not copies).** By default (`reflectAfterTokens: 0`), the reflector runs synchronously right before compaction (`session_before_compact`), recording durable reflections, superseding stale ones, pruning covered observations, and pinning high-value reflections into `project`, `user`, or `task` directly inside `record_reflections`. Pinned lines render the live reflection text from `fullProjection()` on `before_agent_start` (and are omitted from the rendered compaction summary to avoid duplication while freeing summary budget for observations and unpinned reflections): retracted or superseded reflections disappear immediately, replacements inherit the pin automatically, and per-block token limits are enforced deterministically. Setting a positive `reflectAfterTokens` runs that reflector pass in the background instead.
- **O(1) archive presence pointer.** When project archive pages exist under `.pi/amnesia/archive/`, `<amnesia_project>` renders one fixed, cache-stable line pointing fresh sessions to `archive_search` without injecting page contents into the system prompt.

## One recall tool

Use `recall` with `query` to find an exact phrase without an id. A query like `{"query":"E-409"}` searches original text on the current session branch, including entries before compaction and evicted tool output. It returns up to ten matching entry IDs and line numbers, newest entry first. Pass a hit's `id` and `lines` to read more.

`recall` also takes the following IDs.

| Id           | Where it comes from                     | Returns                                            |
| ------------ | --------------------------------------- | -------------------------------------------------- |
| 12 hex chars | compacted memory, `/amnesia:view`       | the observation or reflection with its evidence    |
| 8 hex chars  | a search result or `[amnesia …]` marker | original entry text (`lines`, `grep`, `offset`)    |
| 10 hex chars | an arrival-compression marker           | the original tool text (`lines`, `grep`, `offset`) |

## Project archive

Use `archive_save` for durable knowledge you want available in a later session. Give the page a stable lowercase id, a title, and its complete Markdown body. Saving the same id replaces the page. Use `archive_search` with `query` to find matching pages, or with `id` and an optional `offset` to read one.

Pages and a generated `INDEX.md` live in `.pi/amnesia/archive/` under the Pi working directory. Search scopes itself to that directory. Treat the pages like project files when deciding what to store or commit. `recall` still searches the current session.

## Install

```bash
pi install git:github.com/dimbrici/pi-amnesia@build/dist
```

The `build/dist` branch is rebuilt automatically by CI on every push to `main` with a single bundled `dist/index.ts` for fast startup. Installing `git:github.com/dimbrici/pi-amnesia` without `@build/dist` also works directly from `src/index.ts`.

Remove `pi-observational-memory` first: both register a `recall` tool and compaction hooks. Ledger entries use the `amnesia.*` prefix (`amnesia.observations.recorded`, `amnesia.reflections.recorded`, `amnesia.reflections.superseded`, `amnesia.observations.dropped`, `amnesia.working_context.updated`, `amnesia.folded`, `amnesia.output.compressed`, `amnesia.compaction.pressure`).

Developed and tested against Pi 1.8.

## Settings

In `~/.pi/agent/settings.json` or `.pi/settings.json`, under `"pi-amnesia"`. The old `"observational-memory"` key is read when `"pi-amnesia"` is absent.

```json
{
	"pi-amnesia": {
		"arrivalCompressAfterTokens": 10000
	}
}
```

| Key                          | Default | Meaning                                                                                                            |
| ---------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------ |
| `arrivalCompressAfterTokens` | 10000   | Estimated text tokens above which to compress a new result (4× for failed results). Set `0` to disable new plans.  |
| `memoryPressureRatio`        | 0.75    | Fraction of the proactive compaction threshold at which to inject a one-shot warning. Set `0` to disable warnings. |

See [configuration](docs/configuration.md) for memory settings such as `observeAfterTokens`, `reflectAfterTokens`, `compactAfterTokens`, pool budgets, and model selection. `PI_AMNESIA_PASSIVE` replaces `PI_OBSERVATIONAL_MEMORY_PASSIVE` (both are read).

Commands: `/amnesia:view [full]`, `/amnesia:status`.

## Development

```bash
npm install
npm test          # vitest (unit + e2e + state-machine invariants)
npm run verify    # rebuild dist/index.ts, typecheck, and run e2e + state-machine invariants
npm run typecheck
npm run build     # build local dist/index.ts (ignored by git; CI publishes it to build/dist)
```

The deterministic compressors under `src/guard/compress/` and `src/guard/router.ts` are ported from yet-another-harness and covered by `tests/arrival-compression.test.ts`, `tests/compression-text.test.ts`, and `tests/guard-json.test.ts` / `tests/guard-listing.test.ts`.

## License

MIT. © dimbrici (pi-amnesia) and the pi-observational-memory contributors; see [LICENSE](LICENSE).
