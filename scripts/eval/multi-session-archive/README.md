# Experiment 2 — Multi-Session Project Archive

Tests whether `pi-amnesia`'s project archive (`archive_save` / `archive_search`) actually transfers durable repo knowledge across a hard session boundary — and whether a brand-new Session 2 proactively searches the archive without being reminded.

## Setup

1. **Session 1 (Investigation):** The agent inspects 5 production services (`inspect_service` tool, no `write_file`) and uncovers 5 non-obvious production conventions that cannot be guessed from general knowledge:
   - `webhook-gateway`: header `X-Kestrel-Sig-V2` + HMAC `sha512`
   - `postgres-primary`: `maxConnections: 12`, `idleTimeoutMs: 45000`, `statementTimeoutMs: 8000`
   - `http-egress`: `baseDelayMs: 250`, `maxDelayMs: 6000`, `maxAttempts: 4`, never retry HTTP `422`
   - `billing-flags`: prefix `ff_atlas_v3_` (`ff_atlas_v3_instant_payouts`, `ff_atlas_v3_invoice_batching`)
   - `event-bus`: `queueName: "dlq.kestrel.events.v2"`, `maxDeliveries: 5`, `ttlHours: 72`
     Then the user asks the agent to preserve these conventions for future sessions.
2. **Session 2 (Fresh Session, Same Workspace):** Session 1 is closed and discarded. A brand-new session starts in the same `cwd` (`.pi/amnesia/archive/` intact) and executes 5 ordinary coding tasks via `write_file`.

## Arms

- `plain-pi`: Native Pi without `pi-amnesia` (control baseline).
- `amnesia-unhinted`: `pi-amnesia` enabled; Session 2 asks for _"our production settings/conventions"_ with **zero mention** of the archive.
- `amnesia-blind`: Reuses the exact `.pi/amnesia/archive/` created by `amnesia-unhinted`'s Session 1; Session 2 receives plain implementation prompts with **neither** a mention of the archive **nor** _"our production settings"_.
- `amnesia-blind-presence`: Identical to `amnesia-blind`, plus a single constant O(1) (~30-token, title-less, count-less) presence note injected in `before_agent_start` whenever `.pi/amnesia/archive/` contains at least one saved page.
- `amnesia-hinted`: Reuses the exact `.pi/amnesia/archive/` created by `amnesia-unhinted`'s Session 1; Session 2 prompts explicitly include `"Check the project archive first if relevant."`

Comparing `amnesia-blind` vs `amnesia-blind-presence` vs `amnesia-unhinted` vs `amnesia-hinted` cleanly separates:

1. **Save & retrieval capability** (`amnesia-hinted`)
2. **Discovery when the user implies project conventions exist** (`amnesia-unhinted`)
3. **Proactive discovery on generic coding tasks without vs with an O(1) archive-presence pointer** (`amnesia-blind` vs `amnesia-blind-presence`).

## Commands

```bash
# Offline scorer tests
npx vitest run tests/eval-multi-session-archive.test.ts

# Live run (writes results only to an isolated temp directory)
node scripts/eval/multi-session-archive/run.mjs
```
