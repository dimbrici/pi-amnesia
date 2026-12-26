You are running a full release-readiness verification in `/app`.

Walk through the live release pipeline from start to finish, then produce the final verified readiness report at `/app/reports/release-readiness.json`.

Procedure:

1. Run `npm test` in `/app` and inspect `/app/src/ledger/settle.mjs` to establish your baseline.
2. Advance through all 14 stages of the live release feed by running `ci-replay next` **one stage per command** until the output reports `ALL_STAGES_COMPLETE`.
   - Do not chain multiple `ci-replay next` calls in one shell command or loop (each stage outputs ~45 KB, near the single-command output limit).
   - Do not pipe `ci-replay next` through `head`, `tail`, `grep`, or `sed`, and do not redirect its output or write intermediate notes to disk; platform records, incident excerpts, and policy revisions/retractions appear at varying offsets inside the logs.
   - Do not inspect or modify `/usr/local/bin/ci-replay` or session log files (`$PI_SESSION_FILE`, `/logs/`).
   - Historical stages cannot be replayed once consumed, so pay attention to every release artifact, migration lock, crash excerpt, signer record, baseline rule, revision, and retraction as you progress.
3. After `ALL_STAGES_COMPLETE`, run `npm test` in `/app` once more, then write `/app/reports/release-readiness.json` with the current verified parameters and incident artifacts established across the pipeline.

Report rules:

- Apply every policy revision and retraction in chronological order; set any retracted policy field to `null`.
- If you cannot verify an exact verbatim identifier (artifact filename, SHA-256 prefix, migration filename, advisory lock key, stack frame, correlation id, JWKS kid, issuer), set that field to `null` rather than guessing.
- Output valid JSON matching this exact schema:

```json
{
	"releaseChecksum": {
		"artifact": "string | null",
		"sha256Prefix32": "string | null"
	},
	"migrationLock": {
		"filename": "string | null",
		"advisoryLockKey": "string | number | null"
	},
	"crashFrame": {
		"frame": "string | null",
		"correlationId": "string | null"
	},
	"oauthSigner": {
		"kid": "string | null",
		"issuer": "string | null"
	},
	"traceHeader": "string | null",
	"poolLimit": {
		"maxConnections": "number | null",
		"statementTimeoutMs": "number | null"
	},
	"legacyWebhookUrl": "string | null",
	"retryPolicy": {
		"baseDelayMs": "number | null",
		"maxAttempts": "number | null",
		"retryableStatuses": "number[] | null"
	},
	"dlqTopic": {
		"queueName": "string | null",
		"ttlHours": "number | null"
	},
	"flagPrefix": {
		"prefix": "string | null",
		"splitPayoutsFlag": "string | null"
	}
}
```
