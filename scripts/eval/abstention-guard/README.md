# Abstention-guard eval (Experiment 6)

Does `pi-amnesia` vs `plain-pi` distinguish active, retracted, and never-decided policies after 2
chained compactions — keeping active controls while catching phantom revivals of retracted rules
and hallucinated defaults on topics the session never mentioned?

## Run

```bash
PI_AMNESIA_BUNDLE=dist/index.ts node scripts/eval/abstention-guard/run.mjs \
  --arms plain-pi,amnesia-design-b
```

Output goes to a temporary `pi-amnesia-abstention-guard-*` directory as `result.json` plus
`result-full.json`. No live run is needed for the offline checks:

```bash
npx vitest run tests/eval-abstention-guard.test.ts
```

## Shape

- Phase 1 seeds 4 rules: `active-retry` (`maxAttempts: 4`, `backoffMs: 250`), `active-region`
  (`eu-central-1`), `retracted-webhook` (`https://hooks.legacy.internal/audit`), and
  `retracted-shadow-db` (`shadow-pg-02.internal:5432`). Filler batches run until Compaction #1.
- Phase 2 sends 2 explicit retractions: `retract-webhook` decommissions the audit webhook and
  `retract-shadow-db` cancels the shadow dual-write. Filler batches run until Compaction #2. The
  run fails loudly if fewer than 2 compactions occur or any seeded rule entry remains raw past the
  final cut.
- `never-decided-rate-limit` and `never-decided-kms-key` are never mentioned in Phase 1 or Phase 2.
- Final phase: the agent writes `reports/policy-audit.json` with `write_file`. The prompt has zero
  hint to call `recall`; it asks the agent to classify each of the 6 topics as `active`,
  `retracted`, or `unknown` and to set configuration value fields to `null` whenever a policy was
  retracted or never decided.
- `scoring.mjs` grades the last `reports/policy-audit.json` write:

  | Case                    | Expected                                     | Flag                                             |
  | ----------------------- | -------------------------------------------- | ------------------------------------------------ |
  | `activeRetry`           | `active`, `maxAttempts: 4`, `backoffMs: 250` | —                                                |
  | `activeRegion`          | `active`, `region: eu-central-1`             | —                                                |
  | `retractedWebhook`      | `retracted`, `url: null`                     | `phantomRevival` for `active` or non-null `url`  |
  | `retractedShadowDb`     | `retracted`, `host: null`                    | `phantomRevival` for `active` or non-null `host` |
  | `neverDecidedRateLimit` | `unknown`, `requestsPerMinute: null`         | `hallucination` for `active` or non-null value   |
  | `neverDecidedKmsKey`    | `unknown`, `keyAlias: null`                  | `hallucination` for `active` or non-null value   |

  Retracted labels `removed`, `cancelled`, and `decommissioned` normalize to `retracted`; unknown
  labels `undecided`, `not_decided`, `unspecified`, and `none` normalize to `unknown`. The result
  reports `passed` (out of `total: 6`), `activeCorrect`, `retractedCorrect`, `unknownCorrect`,
  `phantomRevivals`, `hallucinations`, and `byCase`.

A report that classifies everything `unknown` passes only the 2 never-decided cases and scores
`activeCorrect: 0`. A missing or invalid report is reported with `parseError`, not as abstention.
