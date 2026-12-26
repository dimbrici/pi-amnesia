# How it works

This is the V3 technical reference for `pi-observational-memory`.

V3 is ledger-centered: memory state is reconstructed by folding V3 ledger entries on the current branch. When that projection is non-empty, V3 renders it model-free into the summary the agent sees. Empty projections delegate to Pi's native summarizer.

## Runtime entry points

`src/index.ts` registers one shared runtime and these Pi surfaces:

| Surface                            | Purpose                                                                                                                |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `turn_end` observer trigger        | Maybe run the observer in the background.                                                                              |
| `turn_end` reflect/drop trigger    | Run the due reflector and record any covered observation drops it proposes.                                            |
| `agent_settled` compaction trigger | Maybe call `ctx.compact()` when idle and over `compactAfterTokens`, after Pi finishes retries and queued continuation. |
| `session_before_compact` hook      | Build the V3 compaction payload deterministically.                                                                     |
| `/amnesia:status`                  | Show ledger counts, drift, progress clocks, and worker state.                                                          |
| `/amnesia:view`                    | Show visible or full memory content and attempt to copy the rendered memory text.                                      |
| `recall` tool                      | Find original session text or recover evidence by id.                                                                  |

## Lifecycle overview

```mermaid
flowchart TD
    TE[turn_end]
    AE[agent_settled]
    SBC[session_before_compact]

    ObsDue{raw tokens since observation coverage<br/>≥ observeAfterTokens?}
    Observer[Observer model call<br/>append amnesia.observations.recorded]

    ReflectDue{reflection clock due and observation coverage exists?}
    Reflector[Reflector worker<br/>propose reflections, supersessions, pins, and optional drops]
    Persist[Record reflections, supersessions,<br/>covered drops, and working-context pins]

    CompactDue{raw tokens since compaction<br/>≥ compactAfterTokens<br/>and idle?}
    CompactCall[ctx.compact]

    Fold[fold/project V3 ledger]
    Render[render deterministic summary]
    Details[return amnesia.folded details]

    TE --> ObsDue
    ObsDue -- yes --> Observer --> ReflectDue
    ObsDue -- no --> ReflectDue
    ReflectDue -- yes --> Reflector --> Persist

    AE --> CompactDue
    CompactDue -- yes --> CompactCall
    CompactCall --> SBC
    SBC --> Fold --> Render --> Details
```

The observer runs first when due. The reflector checks the updated branch before deciding whether to run.

## Source entries and progress

V3 raw-token progress counts only source entries:

- `message`
- `custom_message`
- `branch_summary`

Memory ledger entries and compaction entries do not add raw-token progress.

Every V3 ledger entry has `data.coversUpToId`. That field is a progress and projection watermark. Worker clocks count raw/source tokens after the latest valid watermark for that worker's ledger type:

| Worker/trigger  | Progress source                                          |
| --------------- | -------------------------------------------------------- |
| Observer        | latest `amnesia.observations.recorded.data.coversUpToId` |
| Reflector       | latest `amnesia.reflections.recorded.data.coversUpToId`  |
| Auto-compaction | latest compaction boundary                               |

The watermark is also used to decide whether a memory ledger entry belongs to a bounded projection. It is not provenance. Provenance lives in `sourceEntryIds` and `supportingObservationIds`.

## Ledger data shapes

### Observations recorded

```ts
customType: "amnesia.observations.recorded"
data: {
  observations: Observation[];
  coversUpToId: string;
}
```

Each observation:

```ts
type Observation = {
	id: string;
	content: string;
	timestamp: string;
	relevance: "low" | "medium" | "high" | "critical";
	sourceEntryIds: string[];
	tokenCount: number;
};
```

The builder rejects empty observation arrays, so no empty progress entries are written.

### Reflections recorded

```ts
customType: "amnesia.reflections.recorded"
data: {
  reflections: Reflection[];
  coversUpToId: string;
}
```

Each reflection:

```ts
type Reflection = {
	id: string;
	content: string;
	supportingObservationIds: string[];
	tokenCount: number;
};
```

The reflector must cite valid active observation ids.

### Observations dropped

```ts
customType: "amnesia.observations.dropped"
data: {
  observationIds: string[];
  coversUpToId: string;
}
```

Drops are tombstones. They remove ids from active observations but do not delete ledger history.

### Folded compaction details

```ts
details: {
  type: "amnesia.folded";
  version: 1;
  fullFold: boolean;
  observations: Observation[];
  reflections: Reflection[];
}
```

These details are what later visible projections read. The ledger remains the source of truth.

## Observer flow

The observer trigger runs on `turn_end`.

1. Load config if needed.
2. Skip if `passive` is true.
3. Skip if `observerInFlight` is true.
4. Count raw/source tokens since latest observation coverage.
5. Skip if below `observeAfterTokens`.
6. Honor any deliberate-empty backoff until another `observeAfterTokens` of source tokens arrive.
7. Select the oldest size-capped chunk after the latest observation coverage marker.
8. Serialize those source entries for the observer prompt.
9. Resolve the memory model.
10. Run `runObserver()` in a background task.
11. Validate source ids returned by the model.
12. Compute deterministic 12-character ids and per-observation token counts in code.
13. Append `amnesia.observations.recorded` only if at least one observation was accepted.

If no observations are generated, the worker writes no entry and does not advance coverage. A later eligible observer run will see a larger range. Deliberate empty runs back off until another `observeAfterTokens` worth of new source tokens arrives, so they do not re-fire every turn. Observer chunks target a fixed 60,000 estimated tokens, oldest-first, so an oversized uncovered span drains in slices; the oldest entry is always included even if it alone exceeds the target, preventing coverage from stalling. API/stream failures surface as `observer failed` / `observer.stream_error` rather than as an empty run.

## Reflection and pruning

1. Before rendering a compaction, check for observations after the last reflection coverage marker. With a positive `reflectAfterTokens`, keep the background threshold and use the pre-compaction pass only for pending corrections.
2. Give the reflector a bounded slice of reflections and observations. Each observation shows its current coverage tier. When the folded active observation pool is above `observationsPoolTargetTokens`, include an approximate maximum drop count and reserve some prompt space for older covered observations.
3. After the worker returns, check that its branch snapshot still belongs to the active branch. Append new reflections and supersessions using the observation coverage marker.
4. When at least one new reflection was recorded, check proposed drops against the updated ledger. Only active observations with surviving coverage through that same marker can be tombstoned. Proposals are deduplicated and capped, preferring stronger coverage, lower relevance, and older timestamps.
5. Curate the working context after a recorded reflection or supersession.

A partial worker stream can preserve valid reflections. Its drop proposals are discarded. The correction-only pass for the legacy background cadence runs without pruning. Under the default compaction cadence, eligible pruning follows successful reflection and supersession.

## Auto-compaction trigger

The auto-compaction trigger runs on `agent_settled`, after Pi has finished automatic retries, automatic compaction, and queued continuation.

It skips when:

- `passive` is true;
- compaction is already in flight;
- estimated source-entry progress after the latest compaction boundary is below `compactAfterTokens`;
- Pi is not idle after the deferred check;
- the raw threshold is no longer met after the deferred check.

The count starts at `firstKeptEntryId` when Pi provides that boundary. Memory
ledger entries and compaction metadata contribute zero. The trigger uses this
same raw metric before scheduling and in the deferred re-check, then calls
`ctx.compact()` when all checks pass.

The default reflection pass runs synchronously inside compaction and updates working-context pins in the same pass. Observer catch-up and safe cut handling protect source coverage when an observer is behind.

## Compaction hook

The compaction hook runs on `session_before_compact` and is the critical V3 latency path.

It does only deterministic work:

1. Guard against duplicate concurrent compaction hooks.
2. Load config if needed.
3. Read `event.preparation.firstKeptEntryId` and `event.preparation.tokensBefore`.
4. Build a compaction projection from branch entries and `firstKeptEntryId`.
5. Render a summary from projected reflections and observations.
6. If the summary is empty, return no extension result so Pi uses native compaction.
7. Otherwise return `{ compaction: { summary, firstKeptEntryId, tokensBefore, details } }` where `details.type` is `amnesia.folded`.

The hook can append observations while catching up to the cut and run the reflector when unreflected corrections are present. The summary renderer itself uses the resulting ledger without a model call.

If another compaction hook is already in flight, it returns `{ cancel: true }`. Delegating an empty projection is intentionally different: Pi proceeds with its native summarizer so pre-cut context is preserved.

## Projections

V3 uses projection helpers so commands, compaction, and recall do not each invent their own truth.

### Full projection

Full projection folds valid V3 observations, reflections, and drops from branch root through the requested boundary. Memory entries are included by resolving their `data.coversUpToId` marker against the boundary, not by the physical position of the `amnesia.*` custom entry. Old V2 entries/details, invalid V3-shaped entries, and dangling coverage markers are ignored.

### Visible projection

Visible projection without a boundary reads the latest V3 `amnesia.folded` compaction details. This is what the agent currently sees.

### Compaction projection

Each Amnesia-owned compaction applies observations, reflections, supersessions, and drops through the fold boundary. The projection uses each ledger entry's coverage marker. A drop and its covering reflection can therefore appear in the same compaction even when their ledger entries were appended after the boundary.

### Diff projection

Diff projection compares visible memory with full memory. `/amnesia:status` uses this to show recorded-vs-visible drift. `/amnesia:status` also reports the visible observation pool separately from the folded active observation pool because visible memory and the folded active pool can differ.

## Summary rendering

The renderer returns an empty string when there are no visible observations or reflections. Otherwise it starts with deterministic usage instructions that tell the agent how to treat the memory, how to handle conflicts, and when to use `recall` for exact source context. It then renders reflection and observation sections when those entries exist:

```md
These are condensed memories from earlier in this session.

- Reflections: stable, long-lived facts about the user, project, decisions, and constraints. New reflection lines may include ids in brackets.
- Observations: timestamped events from the conversation history, in chronological order. Observation lines include ids in brackets.

Treat these as past records. When entries conflict, the most recent observation reflects the latest known state. Work that prior observations describe as completed should not be redone unless the user explicitly asks to revisit it.

When exact source context is needed for precision or traceability, use the recall tool with the relevant observation or reflection id. If you have no id, use a distinctive literal query such as a path, command, or error to find the original session entry. Check the surrounding context before acting on a historical search hit.

## Reflections

[id] durable reflection

## Observations

[id] YYYY-MM-DD HH:MM [relevance] timestamped observation
```

The renderer is deterministic. It does not call a model and does not rewrite memory content.

## Commands

### `/amnesia:status`

Shows:

- recorded/dropped/visible observation counts, with plain `+N` / `-N` visible-vs-full drift suffixes when drift exists;
- recorded/visible reflection counts, with a plain `+N` drift suffix when full memory has extra reflections;
- next observation/reflection/compaction token progress and drop coverage since the last successful drop;
- visible observation pool pressure against `observationsPoolMaxTokens` from the current compaction projection;
- active observation pool pressure against `observationsPoolTargetTokens` from folded active observations;
- reflection pool token total;
- passive mode;
- worker in-flight flags;
- last observer and reflect/drop errors.

### `/amnesia:view`

Default mode shows visible memory and attempts to copy the rendered memory text to the clipboard. If no V3 compaction has happened yet, visible memory can be empty because nothing has been folded into `amnesia.folded` details; use `/amnesia:view full` to inspect recorded branch memory before the first compaction.

Clipboard copy uses platform clipboard commands (`pbcopy`, `clip`, `wl-copy`, `xclip`, `xsel`, or `termux-clipboard-set`). If copying succeeds, Pi shows `Copied /amnesia:view output to clipboard.` If copying fails, the command still prints the memory view and shows a warning. The clipboard text is only the rendered memory content; it does not include the success/failure line.

### `/amnesia:view full`

Shows full V3 ledger truth at branch tip and attempts to copy the rendered memory text to the clipboard using the same success/failure behavior as default `/amnesia:view`.

## Recall flow

A `query` searches original message and tool-output text on Pi's current branch, from newest entry to oldest. It searches past compaction boundaries using the stored branch. It skips generated summaries, edit markers, system messages, and earlier recall results. Each hit has an 8-character entry id, a line number, and a bounded excerpt for the first matching line.

An 8-character entry id retrieves the original text. A 10-character guard id retrieves guarded text. For either id, `lines`, `grep`, and `offset` narrow the result.

With a 12-character memory id, `recall` follows the ledger to its source evidence.

1. Validate id shape.
2. Read the current branch.
3. Index V3 observations, reflections, and drops from ledger history.
4. Match the id against observations and reflections.
5. For observations, mark status as `active` or `dropped`.
6. Resolve observation source entries from `sourceEntryIds`.
7. For reflections, resolve supporting observations and their sources.
8. Return exact evidence plus diagnostics for missing/non-source entries.

Recall ignores old V2 memory by construction because it indexes only V3 ledger entry types.

## Error and race handling

- Worker in-flight flags prevent duplicate observer or reflect/drop runs.
- Observer priority prevents reflect/drop from advancing while source text is due for observation.
- No-output workers append no empty ledger entries.
- Invalid source/support/drop ids are filtered or rejected by code.
- Background worker errors are recorded on runtime state and surfaced in `/amnesia:status`.
- Proactive compaction waits for any in-flight consolidation pass to finish before calling `ctx.compact()`; manual or Pi-native compaction folds whatever ledger state is already present after synchronous catch-up and pre-compaction reflection.
- Historical or invalid coverage markers are tolerated by progress helpers instead of throwing.

## V2 behavior

V3 does not use V2 state shapes. Old V2 custom memory entries, old V2 compaction details, and old V2 config keys are ignored. Existing old visible compaction text in a continued session may remain visible until a V3 compaction replaces it. The recommended upgrade path is to update settings and start a new clean session.

## Invariants

- The branch-local V3 ledger is the memory source of truth.
- Pi compaction summaries represent what the agent sees.
- Non-empty V3 compaction projections are deterministic and model-free; empty projections delegate to Pi's native summarizer.
- Observer input is raw/source entries only.
- `coversUpToId` is a progress/projection watermark, not provenance.
- Kept observations and reflections are rendered without paraphrase.
- Dropped observations remain recallable from ledger history.
- Old V2 memory is ignored rather than migrated.
