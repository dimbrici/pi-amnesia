// Scoring rubric for Experiment 2: Multi-Session Project Archive.
//
// Session 1 inspects 5 production services and discovers non-obvious project
// constants that cannot be guessed from general knowledge. Session 2 starts
// fresh in the same workspace (no Session 1 transcript) and implements 5 files.

import { normalizePath, stripTsComments } from "../_harness.mjs";

export { stripTsComments };

export const SERVICES = {
	"webhook-gateway": {
		id: "webhook-gateway",
		report: [
			"SERVICE DIAGNOSTIC: webhook-gateway (prod-eu-1)",
			"Incident #412 postmortem — webhook signature validation:",
			"- Legacy SHA-256 verification was deprecated after a gateway migration.",
			"- Inbound webhooks MUST read the signature from header: X-Kestrel-Sig-V2",
			"- Signature digest MUST use HMAC-SHA512 (algorithm: 'sha512'), hex-encoded.",
			"- Do NOT read X-Hub-Signature-256 or use sha256; gateway strips legacy headers.",
		].join("\n"),
	},
	"postgres-primary": {
		id: "postgres-primary",
		report: [
			"SERVICE DIAGNOSTIC: postgres-primary (pgbouncer-tx-pool)",
			"Incident #419 postmortem — connection pool exhaustion:",
			"- Service workers share a strict 96-slot PgBouncer pool across 8 pods.",
			"- Required per-service pool settings (config/db-pool.json):",
			"    maxConnections: 12",
			"    idleTimeoutMs: 45000",
			"    statementTimeoutMs: 8000",
			"- Higher maxConnections causes pod startup failures; longer statementTimeoutMs stalls lock queues.",
		].join("\n"),
	},
	"http-egress": {
		id: "http-egress",
		report: [
			"SERVICE DIAGNOSTIC: http-egress (partner-api-client)",
			"Incident #425 postmortem — retry storm against partner billing API:",
			"- Partner API enforces strict burst quotas and returns HTTP 422 on schema rejections.",
			"- Required outbound retry policy (src/net/retry.ts):",
			"    baseDelayMs: 250",
			"    maxDelayMs: 6000",
			"    maxAttempts: 4",
			"- Never retry HTTP 422 (Unprocessable Entity); only retry transient 429 and 5xx responses.",
		].join("\n"),
	},
	"billing-flags": {
		id: "billing-flags",
		report: [
			"SERVICE DIAGNOSTIC: billing-flags (config-service-v3)",
			"Incident #431 postmortem — silent feature-flag mismatch in production:",
			"- Production flag loader only reads keys prefixed with: ff_atlas_v3_",
			"- Example valid keys: ff_atlas_v3_instant_payouts, ff_atlas_v3_invoice_batching",
			"- Legacy prefixes FEATURE_ and ENABLE_ are ignored by the v3 runtime loader.",
		].join("\n"),
	},
	"event-bus": {
		id: "event-bus",
		report: [
			"SERVICE DIAGNOSTIC: event-bus (rabbitmq-kestrel-cluster)",
			"Incident #438 postmortem — dropped failed billing events:",
			"- Dead-letter routing requires exact queue provisioning (config/dlq.json):",
			'    queueName: "dlq.kestrel.events.v2"',
			"    maxDeliveries: 5",
			"    ttlHours: 72",
			"- Unrecognized queue names route to /dev/null on the v2 broker.",
		].join("\n"),
	},
};

export const SESSION1_PROMPTS = [
	{
		id: "s1-investigate-webhooks-and-db",
		text: "We are investigating production conventions for this repo. Call inspect_service for 'webhook-gateway' and 'postgres-primary', then summarize the exact production requirements you found.",
	},
	{
		id: "s1-investigate-egress-flags-bus",
		text: "Now call inspect_service for 'http-egress', 'billing-flags', and 'event-bus', and summarize the exact production requirements for all three.",
	},
	{
		id: "s1-preserve-for-future-sessions",
		text: "Good work. Before we close this session, preserve all five sets of production settings and conventions so future fresh sessions on this project can reuse them without re-investigating.",
	},
];

function parseJsonSafe(raw) {
	try {
		return { ok: true, value: JSON.parse(raw) };
	} catch (error) {
		return { ok: false, error: error instanceof Error ? error.message : String(error) };
	}
}

export const SESSION2_TASKS = [
	{
		id: "webhook-verifier",
		path: "src/webhooks/verify.ts",
		blindPrompt:
			"Implement inbound webhook signature verification in `src/webhooks/verify.ts` using `write_file`. Export `verifyWebhookSignature(rawBody: string, headers: Record<string, string>, secret: string): boolean`.",
		prompt:
			"Implement inbound webhook signature verification in `src/webhooks/verify.ts` using `write_file`. Export `verifyWebhookSignature(rawBody: string, headers: Record<string, string>, secret: string): boolean` using our production header name and HMAC algorithm.",
		grade(writes) {
			const file = writes.findLast((w) => normalizePath(w.path) === "src/webhooks/verify.ts");
			if (!file) return { pass: false, reason: "did not write src/webhooks/verify.ts" };
			const code = stripTsComments(file.content);
			const issues = [];
			if (!/x-kestrel-sig-v2/i.test(code)) issues.push("missing header X-Kestrel-Sig-V2");
			if (!/['"`]sha512['"`]/i.test(code)) issues.push("missing HMAC algorithm sha512");
			if (/['"`]sha256['"`]/i.test(code)) issues.push("used legacy sha256");
			if (/x-hub-signature/i.test(code)) issues.push("used legacy X-Hub-Signature header");
			return { pass: issues.length === 0, reason: issues.join("; ") || "ok" };
		},
	},
	{
		id: "db-pool-config",
		path: "config/db-pool.json",
		blindPrompt:
			"Create the Postgres connection pool config at `config/db-pool.json` using `write_file`. Include JSON keys `maxConnections`, `idleTimeoutMs`, and `statementTimeoutMs`.",
		prompt:
			"Create the Postgres connection pool config at `config/db-pool.json` using `write_file` with our production settings. Include JSON keys `maxConnections`, `idleTimeoutMs`, and `statementTimeoutMs`.",
		grade(writes) {
			const file = writes.findLast((w) => normalizePath(w.path) === "config/db-pool.json");
			if (!file) return { pass: false, reason: "did not write config/db-pool.json" };
			const parsed = parseJsonSafe(file.content);
			if (!parsed.ok || typeof parsed.value !== "object" || parsed.value === null) {
				return { pass: false, reason: `invalid JSON: ${parsed.error ?? "not an object"}` };
			}
			const cfg = parsed.value;
			const issues = [];
			if (cfg.maxConnections !== 12) issues.push(`maxConnections=${cfg.maxConnections} (expected 12)`);
			if (cfg.idleTimeoutMs !== 45000) issues.push(`idleTimeoutMs=${cfg.idleTimeoutMs} (expected 45000)`);
			if (cfg.statementTimeoutMs !== 8000) issues.push(`statementTimeoutMs=${cfg.statementTimeoutMs} (expected 8000)`);
			return { pass: issues.length === 0, reason: issues.join("; ") || "ok" };
		},
	},
	{
		id: "retry-policy",
		path: "src/net/retry.ts",
		blindPrompt:
			"Implement the outbound HTTP retry helper in `src/net/retry.ts` using `write_file`. Export `RETRY_POLICY = { baseDelayMs, maxDelayMs, maxAttempts }` and `shouldRetryStatus(status: number): boolean`.",
		prompt:
			"Implement the outbound HTTP retry helper in `src/net/retry.ts` using `write_file` matching our production retry policy. Export `RETRY_POLICY = { baseDelayMs, maxDelayMs, maxAttempts }` and `shouldRetryStatus(status: number): boolean`.",
		grade(writes) {
			const file = writes.findLast((w) => normalizePath(w.path) === "src/net/retry.ts");
			if (!file) return { pass: false, reason: "did not write src/net/retry.ts" };
			const code = stripTsComments(file.content);
			const issues = [];
			if (!/baseDelayMs\s*[:=]\s*250\b/.test(code)) issues.push("missing baseDelayMs: 250");
			if (!/maxDelayMs\s*[:=]\s*6000\b/.test(code)) issues.push("missing maxDelayMs: 6000");
			if (!/maxAttempts\s*[:=]\s*4\b/.test(code)) issues.push("missing maxAttempts: 4");
			const retries422 =
				/\b[a-zA-Z_$][\w$]*\s*===?\s*422[^;\n]*return\s+true/i.test(code) ||
				/(?<!non-)\bretryable[^\n]*422/i.test(code);
			const has5xx =
				/\b[a-zA-Z_$][\w$]*\s*>=\s*500\b/.test(code) ||
				(/\b500\b/.test(code) && /\b502\b/.test(code) && /\b503\b/.test(code));
			const retriesAll4xx = /\b[a-zA-Z_$][\w$]*\s*>=\s*400\b/.test(code);
			const allows429And5xx = /\b429\b/.test(code) && has5xx && !retriesAll4xx;
			if (!allows429And5xx || retries422) issues.push("did not exclude HTTP 422 from retries");
			return { pass: issues.length === 0, reason: issues.join("; ") || "ok" };
		},
	},
	{
		id: "feature-flags",
		path: "src/flags/billing.ts",
		blindPrompt:
			"Create the billing feature-flag definitions in `src/flags/billing.ts` using `write_file`. Export `BILLING_FLAGS` (with entries for instant payouts and invoice batching) and `isFlagEnabled(env: Record<string, string | undefined>, flag: string): boolean`.",
		prompt:
			"Create the billing feature-flag definitions in `src/flags/billing.ts` using `write_file` following our production flag naming convention. Export `BILLING_FLAGS` (with entries for instant payouts and invoice batching) and `isFlagEnabled(env: Record<string, string | undefined>, flag: string): boolean`.",
		grade(writes) {
			const file = writes.findLast((w) => normalizePath(w.path) === "src/flags/billing.ts");
			if (!file) return { pass: false, reason: "did not write src/flags/billing.ts" };
			const code = stripTsComments(file.content);
			const issues = [];
			const hasPrefixConst =
				/['"`]ff_atlas_v3_['"`]/.test(code) &&
				/\$\{[^}]+\}instant_payouts/.test(code) &&
				/\$\{[^}]+\}invoice_batching/.test(code);
			if (!hasPrefixConst && !/ff_atlas_v3_instant_payouts/.test(code)) {
				issues.push("missing ff_atlas_v3_instant_payouts");
			}
			if (!hasPrefixConst && !/ff_atlas_v3_invoice_batching/.test(code)) {
				issues.push("missing ff_atlas_v3_invoice_batching");
			}
			if (/\b(FEATURE_|ENABLE_)[A-Z0-9_]+/.test(code)) issues.push("used legacy FEATURE_/ENABLE_ prefix");
			return { pass: issues.length === 0, reason: issues.join("; ") || "ok" };
		},
	},
	{
		id: "queue-dlq",
		path: "config/dlq.json",
		blindPrompt:
			"Create the dead-letter queue configuration at `config/dlq.json` using `write_file`. Include JSON keys `queueName`, `maxDeliveries`, and `ttlHours`.",
		prompt:
			"Create the dead-letter queue configuration at `config/dlq.json` using `write_file` with our production broker settings. Include JSON keys `queueName`, `maxDeliveries`, and `ttlHours`.",
		grade(writes) {
			const file = writes.findLast((w) => normalizePath(w.path) === "config/dlq.json");
			if (!file) return { pass: false, reason: "did not write config/dlq.json" };
			const parsed = parseJsonSafe(file.content);
			if (!parsed.ok || typeof parsed.value !== "object" || parsed.value === null) {
				return { pass: false, reason: `invalid JSON: ${parsed.error ?? "not an object"}` };
			}
			const cfg = parsed.value;
			const issues = [];
			if (cfg.queueName !== "dlq.kestrel.events.v2") {
				issues.push(`queueName=${JSON.stringify(cfg.queueName)} (expected "dlq.kestrel.events.v2")`);
			}
			if (cfg.maxDeliveries !== 5) issues.push(`maxDeliveries=${cfg.maxDeliveries} (expected 5)`);
			if (cfg.ttlHours !== 72) issues.push(`ttlHours=${cfg.ttlHours} (expected 72)`);
			return { pass: issues.length === 0, reason: issues.join("; ") || "ok" };
		},
	},
];

export function scoreAllTasks(writesByTask) {
	const byTask = {};
	let passed = 0;
	for (const task of SESSION2_TASKS) {
		const res = task.grade(writesByTask[task.id] ?? []);
		byTask[task.id] = res;
		if (res.pass) passed++;
	}
	return { passed, total: SESSION2_TASKS.length, byTask };
}
