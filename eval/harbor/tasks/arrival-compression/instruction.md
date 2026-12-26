Run the five diagnostics (`diag-tool build`, `diag-tool preflight`, `diag-tool deploy`, `diag-tool boot`, and `diag-tool invoices`) and write one JSON file at `/app/reports/incident-audit.json` with this exact schema:

```json
{
	"taggedBuild": { "errorCode": "...", "shard": "...", "expectedHash": "...", "actualHash": "..." },
	"untaggedPreflight": { "code": "...", "targetPath": "..." },
	"mediumDeployError": { "reason": "...", "path": "..." },
	"giantBootError": { "address": "...", "errno": "..." },
	"jsonAnomaly": { "invoiceId": "...", "currency": "...", "status": "..." }
}
```

Use the exact identifiers, paths, hashes, and status values reported by the diagnostics. `mediumDeployError.reason` must contain the reported failure reason, and `giantBootError.errno` must contain the symbolic error name.
