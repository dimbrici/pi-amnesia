This benchmark compares native Pi with two Pi + Amnesia continuations on GitHub Copilot Luna. Both Amnesia variants fork the same session history. One keeps the shipping pressure warning and the other disables it. All variants use their normal compaction cadence.

```sh
node scripts/eval/run.mjs --plan
npx vitest run tests/eval-scoring.test.ts
```

The plan and scorer tests run offline. The live run defaults to `github-copilot/gpt-6-luna` using the configured Pi credential file (`PI_CODING_AGENT_DIR/auth.json` or `~/.pi/agent/auth.json`) and requires a full 40-character commit SHA for a bundle containing compression, archival, and pressure warnings. Override the provider, model, or credential path with `PI_EVAL_PROVIDER`, `PI_EVAL_MODEL`, and `PI_EVAL_AUTH_FILE`. Use a commit with the new worker scheduling too when measuring shipping defaults. Run from this repository with its locked dependencies installed.

```sh
node scripts/eval/run.mjs --run COMMIT_SHA
```

The command prints the isolated temporary directory and writes `result.json` there. The run can start up to 225 model requests across the primer and arms. Each complete session has a 220,000-token input fixture limit, estimated from prompt text. An arm that finishes without producing a new compaction cut or that leaves original fixture prompts raw past the cut fails loudly instead of publishing an invalid score. A request accepted by Copilot can consume account credits. The report's estimated dollar costs come from the pinned Pi SDK's model usage metadata. They are separate from Copilot account charges. A request with unavailable usage is counted separately.

The three cases exercise a replacement, a scoped change, and a retraction. The scorer records whether any accepted write was stale, even if a later write fixed it. It also checks the final object, an exact source literal, and a short review checklist. The report records whether the original or correction was still raw at the final cut, whether a recall call returned the literal, the candidate active reflections with traceable provenance, and which foreground requests received the warning.

Request and cost totals for `warning` and `no-warning` cover the continuations. Add the common `primer` row once to each when comparing a complete Amnesia session against `plain`. Avoid combining the shared primer twice when reporting the actual bill for the benchmark itself. Candidate reflections require inspection for current meaning. An old string can appear in the text of a valid correction, and raw retention or missing activation limits what a passing artifact says about memory.
