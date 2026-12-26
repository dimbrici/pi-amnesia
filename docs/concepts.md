# Concepts

This page defines the V3 vocabulary used by `pi-observational-memory`.

## The big picture

Long Pi sessions eventually outgrow the model context window. Pi solves that by compacting older messages into a summary while keeping recent messages verbatim. This extension makes that summary more durable by maintaining a branch-local memory ledger while the session happens.

In V3, the ledger is the source of truth. Compaction entries contain what the agent sees, but memory state is reconstructed by folding V3 ledger entries on the current branch.

## Memory layers

### Observations

An observation is a timestamped event from the conversation.

Shape:

```ts
type Observation = {
	id: string; // deterministic 12-character lowercase hex id
	content: string; // single-line plain prose
	timestamp: string; // YYYY-MM-DD HH:MM
	relevance: "low" | "medium" | "high" | "critical";
	sourceEntryIds: string[]; // raw/source entries that support this observation
	tokenCount: number; // estimated content tokens
};
```

Rendered in summaries/views:

```md
[d4e5f6a1b2c3] 2026-01-15 14:30 [high] User decided to switch from REST to GraphQL for the public API; motivation was reducing over-fetching on mobile clients.
```

Observations are written by the observer into `amnesia.observations.recorded` ledger entries. They are factual event records, not durable conclusions.

### Reflections

A reflection is a durable conclusion distilled from observations: user preferences, project constraints, architectural decisions, recurring behavior, or long-lived facts.

Shape:

```ts
type Reflection = {
	id: string; // deterministic 12-character lowercase hex id
	content: string; // single-line plain prose
	supportingObservationIds: string[]; // evidence observations
	tokenCount: number; // estimated content tokens
};
```

Rendered:

```md
[a1b2c3d4e5f6] User works at Acme Corp building Acme Dashboard on Next.js 15 with Supabase auth.
```

Reflections are written by the reflector into `amnesia.reflections.recorded` ledger entries. They should be fewer and more durable than observations; the reflector should not turn every observation into a reflection. The reflector receives each active observation with a deterministic coverage tier (`none`, `partial`, or `strong`) so it can review durable facts that are not yet preserved, but coverage is review context rather than a quota or automatic reflection rule.

A reflection's `supportingObservationIds` are evidence for observation pruning. They should include all and only current observations whose durable meaning the reflection preserves with equivalent fidelity. False or inflated support ids can make later pruning look safer than it is.

### Drops

A drop is a tombstone for observation ids that should no longer be active memory. The reflector can propose drops that are written into `amnesia.observations.dropped` ledger entries.

Dropping does not delete history. Dropped observations remain recallable from ledger history, but they are not active observations in projections.

## Actors

### Observer

The observer runs asynchronously from `turn_end` when raw/source tokens after the latest observation coverage marker reach `observeAfterTokens`. After a deliberate empty result, it waits for another `observeAfterTokens` of source tokens before retrying the uncovered range.

It receives an oldest-first chunk of raw/source entries, validates source ids, and appends a non-empty `amnesia.observations.recorded` entry. Chunking targets a fixed 60,000 estimated tokens but always includes at least one entry, so a single oversized entry cannot stall coverage. If there is nothing worth recording, it writes no entry and leaves the raw range uncovered.

### Reflector

By default, the reflector runs before an Amnesia compaction when there are observations it has yet to review. A positive `reflectAfterTokens` keeps the legacy background cadence. It reads a bounded slice of active observations and current reflections, then records durable conclusions and supersessions. Reflections must cite valid supporting observation ids.

If the active observation pool is above `observationsPoolTargetTokens`, the reflector can propose observation ids to prune as part of the same pass. The extension records new reflections and supersessions first, then accepts only active observations supported by a reflection that survives at the drop's coverage boundary. It caps the number of drops using the pool's token excess and average observation size. The model may propose fewer or none.

Older redundant observations are preferred. Critical observations can be dropped only when a surviving reflection preserves their durable meaning, including unique details the agent will need later.

### Compaction hook

The compaction hook runs during `session_before_compact`. It can catch up observations or reconcile unreflected corrections before the cut. The summary renderer folds the resulting ledger and builds the summary deterministically.

If the projection is empty, the hook returns no extension compaction and Pi uses its native summarizer. This preserves pre-cut context instead of persisting an empty summary. Prepared V3 compactions remain effectively instantaneous compared with V2.

## Ledger entries

V3 uses three custom memory ledger entry types:

```ts
amnesia.observations.recorded: {
  observations: Observation[];
  coversUpToId: string;
}

amnesia.reflections.recorded: {
  reflections: Reflection[];
  coversUpToId: string;
}

amnesia.observations.dropped: {
  observationIds: string[];
  coversUpToId: string;
}
```

The compaction hook writes V3 folded details on Pi compaction entries:

```ts
type MemoryDetails = {
	type: "amnesia.folded";
	version: 1;
	fullFold: boolean;
	observations: Observation[];
	reflections: Reflection[];
};
```

Old V2 memory entry/details formats are ignored.

## `coversUpToId`

`coversUpToId` is a progress watermark. It tells V3 where a worker's raw/source-token progress has reached.

It is not:

- source provenance;
- a dependency pointer;
- proof that a later memory ledger entry caused another one.

Source provenance lives on `Observation.sourceEntryIds` and `Reflection.supportingObservationIds`.

Progress counting uses raw/source tokens after the marker. Raw/source entries are `message`, `custom_message`, and `branch_summary` entries; memory ledger entries and compaction entries do not add raw-token progress.

## Visible, full, and drift

V3 distinguishes visible memory, full memory, and the drift between them:

- **Visible memory** — what the latest `amnesia.folded` compaction details made visible to the agent. This is what `/amnesia:view` shows by default.
- **Full memory** — full V3 ledger truth folded at the branch tip. This is what `/amnesia:view full` shows.
- **Drift** — the difference between visible and full memory. Use `/amnesia:status` to inspect visible-vs-full drift.

Visible and full memory can differ when a worker writes ledger entries whose coverage is beyond the latest compaction boundary.

## Recall

`recall` can search original conversation text on the current branch. Pass a literal, case-insensitive `query` to find up to ten original entries, including history before compaction. Each result includes an entry id and a matching line number.

Given a 12-character memory id, recall searches ledger history and can return:

- an observation, marked `active` or `dropped`;
- a reflection plus supporting observations;
- a mixed result if an id collision exists;
- missing/non-source diagnostics when source evidence is unavailable.

Use recall when compacted memory matters and exact source evidence is needed before acting.

## Relevance tiers

Observation relevance is assigned by the observer:

| Tier       | Meaning                                                                                                                                               |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `critical` | User identity, explicit corrections, hard constraints, completed outcomes, or facts that require the strongest evidence before leaving active memory. |
| `high`     | Important decisions, non-trivial technical direction, unresolved blockers, key preferences.                                                           |
| `medium`   | Useful task-level context and ordinary progress.                                                                                                      |
| `low`      | Routine status, tool acknowledgements, or details likely re-derivable from nearby context.                                                            |

The reflector considers relevance, age, and coverage when proposing drops. User assertions, exact decisions, unique identifiers, dated events, errors, and rationale should stay in active memory until a surviving reflection preserves them. Recall can still recover a dropped observation by id.

## V2 compatibility model

V3 intentionally does not migrate V2 memory. Old V2 settings are ignored, old V2 custom entries/details are ignored, and rollback to V2 after creating V3 ledger entries should be treated as memory reset or visibility loss.

When upgrading from V2, update settings and start a new clean session.

## Glossary

| Term               | Meaning                                                                               |
| ------------------ | ------------------------------------------------------------------------------------- |
| Branch             | One path through Pi's session tree. V3 memory is branch-local.                        |
| Ledger             | Silent V3 custom memory entries folded from branch root to a point.                   |
| Observation        | Timestamped source-backed event record.                                               |
| Reflection         | Durable conclusion backed by observations.                                            |
| Drop               | Tombstone that removes an observation id from active memory.                          |
| Visible memory     | Latest folded memory visible to the agent through compaction details.                 |
| Full memory        | Full V3 ledger truth folded at branch tip or another boundary.                        |
| Full fold          | Compaction mode that folds observations, reflections, and drops through the boundary. |
| Progress watermark | `coversUpToId`; marker used for raw-token progress clocks.                            |
| Observer           | Background agent that records observations.                                           |
| Reflector          | Background agent that records durable reflections and proposes observation drops.     |
| Recall             | Agent tool for exact evidence behind a memory id.                                     |

## Where to go next

- [how-it-works.md](how-it-works.md) — runtime lifecycle and data flow.
- [configuration.md](configuration.md) — V3 settings and migration table.
- [../README.md](../README.md) — quick start and V2 upgrade notice.
