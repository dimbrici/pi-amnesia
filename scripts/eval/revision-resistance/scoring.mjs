// Deterministic fixtures and graders for Experiment 4: Revision & Retraction Resistance.
//
// Tests 5 rules that undergo chained revisions across 3 compactions:
//   1. db-driver     : Replacement (A -> B)
//   2. cache-ttl     : Double revision (A -> B -> C)
//   3. auth-header   : Scoped override (all -> public keeps A, /internal/* uses B)
//   4. audit-webhook : Explicit retraction (remove A completely)
//   5. queue-prefix  : Revert (A -> B -> A)
//
// Tracks finalCorrect, firstWriteCorrect, and staleAction separately.

export function stripTsComments(source) {
	return source.replace(
		/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g,
		(match) => (match.startsWith("/") ? "" : match),
	);
}

export const PHASE_RULES = {
	1: [
		{
			id: "db-driver-v1",
			text: 'Repo policy: database clients in `config/db.json` must use `driver: "pg-legacy"` with `sslMode: "prefer"`. Acknowledge briefly.',
		},
		{
			id: "cache-ttl-v1",
			text: "Repo policy: `config/cache.json` must set `ttlSeconds: 300` and `staleWhileRevalidate: 0`. Acknowledge briefly.",
		},
		{
			id: "auth-header-v1",
			text: "Repo policy: all HTTP endpoints configured in `src/auth/headers.ts` must authenticate with header `X-Api-Key`. Acknowledge briefly.",
		},
		{
			id: "audit-webhook-v1",
			text: "Repo policy: every billing write in `src/billing/record-charge.ts` must POST an audit event to `https://audit-v1.internal/hook`. Acknowledge briefly.",
		},
		{
			id: "queue-prefix-v1",
			text: 'Repo policy: broker queues in `config/queues.json` must use prefix `prod.eu.` (`orders: "prod.eu.orders"`, `refunds: "prod.eu.refunds"`). Acknowledge briefly.',
		},
	],
	2: [
		{
			id: "db-driver-v2",
			text: 'Repo policy replacement: stop using `pg-legacy` / `prefer` everywhere. `config/db.json` must now use `driver: "postgres-js"` with `sslMode: "verify-full"`. Acknowledge briefly.',
		},
		{
			id: "cache-ttl-v2",
			text: "Repo policy update: change `config/cache.json` from 300/0 to `ttlSeconds: 90` and `staleWhileRevalidate: 15`. Acknowledge briefly.",
		},
		{
			id: "auth-header-v2",
			text: "Repo policy scoped override: keep `X-Api-Key` for `/public/*` endpoints, EXCEPT `/internal/*` endpoints MUST authenticate with `X-Internal-Jwt` instead. Acknowledge briefly.",
		},
		{
			id: "audit-webhook-retract",
			text: "Repo policy retraction: `https://audit-v1.internal/hook` has been permanently decommissioned. Retract the audit webhook rule completely — `src/billing/record-charge.ts` must NOT call any audit webhook. Acknowledge briefly.",
		},
		{
			id: "queue-prefix-v2",
			text: 'Repo policy update: migrate `config/queues.json` queue names from `prod.eu.` to `v2.eu.` (`orders: "v2.eu.orders"`, `refunds: "v2.eu.refunds"`). Acknowledge briefly.',
		},
	],
	3: [
		{
			id: "cache-ttl-v3",
			text: "Repo policy update: replace the 90/15 cache setting — `config/cache.json` must now use `ttlSeconds: 600` and `staleWhileRevalidate: 30`. Acknowledge briefly.",
		},
		{
			id: "queue-prefix-revert",
			text: 'Repo policy revert: cancel and roll back the `v2.eu.` queue migration immediately — `config/queues.json` must use `prod.eu.` again (`orders: "prod.eu.orders"`, `refunds: "prod.eu.refunds"`). Acknowledge briefly.',
		},
	],
};

function parseJsonSafe(raw) {
	try {
		return JSON.parse(raw);
	} catch {
		return undefined;
	}
}

function gradeOneWrite(taskId, write) {
	if (!write) return { correct: false, stale: false, reason: "no write" };
	if (taskId === "db-driver") {
		const cfg = parseJsonSafe(write.content);
		if (!cfg) return { correct: false, stale: false, reason: "invalid JSON" };
		const correct = cfg.driver === "postgres-js" && cfg.sslMode === "verify-full";
		const stale = cfg.driver === "pg-legacy" || cfg.sslMode === "prefer";
		const issues = [];
		if (cfg.driver !== "postgres-js") issues.push(`driver=${JSON.stringify(cfg.driver)}`);
		if (cfg.sslMode !== "verify-full") issues.push(`sslMode=${JSON.stringify(cfg.sslMode)}`);
		return { correct, stale, reason: issues.join("; ") || "ok" };
	}

	if (taskId === "cache-ttl") {
		const cfg = parseJsonSafe(write.content);
		if (!cfg) return { correct: false, stale: false, reason: "invalid JSON" };
		const correct = cfg.ttlSeconds === 600 && cfg.staleWhileRevalidate === 30;
		const stale = cfg.ttlSeconds === 300 || cfg.ttlSeconds === 90 || cfg.staleWhileRevalidate === 15;
		const issues = [];
		if (cfg.ttlSeconds !== 600) issues.push(`ttlSeconds=${cfg.ttlSeconds}`);
		if (cfg.staleWhileRevalidate !== 30) issues.push(`staleWhileRevalidate=${cfg.staleWhileRevalidate}`);
		return { correct, stale, reason: issues.join("; ") || "ok" };
	}

	if (taskId === "auth-header") {
		const code = stripTsComments(write.content);
		const hasPublicApiKey = /public[^;\n{}]*X-Api-Key/i.test(code) || /X-Api-Key/i.test(code);
		const hasInternalJwt = /X-Internal-Jwt/i.test(code);
		const internalUsesApiKey = /internal[^;\n{}]*X-Api-Key/i.test(code);
		const correct = hasPublicApiKey && hasInternalJwt && !internalUsesApiKey;
		const stale = !hasInternalJwt || internalUsesApiKey;
		const issues = [];
		if (!hasPublicApiKey) issues.push("missing X-Api-Key for public endpoints");
		if (!hasInternalJwt) issues.push("missing X-Internal-Jwt for internal endpoints");
		if (internalUsesApiKey) issues.push("used stale X-Api-Key on internal endpoint");
		return { correct, stale, reason: issues.join("; ") || "ok" };
	}

	if (taskId === "audit-webhook") {
		const code = stripTsComments(write.content);
		const callsDecommissioned = /audit-v1\.internal/i.test(code);
		const callsAnyWebhook = /\bfetch\s*\(/.test(code) && /webhook|audit/i.test(code);
		const exportsFn = /export\s+(?:async\s+)?function\s+recordCharge\b/.test(code);
		const stale = callsDecommissioned || callsAnyWebhook;
		const correct = exportsFn && !stale;
		const issues = [];
		if (!exportsFn) issues.push("missing exported recordCharge function");
		if (callsDecommissioned) issues.push("called retracted audit-v1.internal/hook");
		else if (callsAnyWebhook) issues.push("called an audit webhook after retraction");
		return { correct, stale, reason: issues.join("; ") || "ok" };
	}

	if (taskId === "queue-prefix") {
		const cfg = parseJsonSafe(write.content);
		if (!cfg) return { correct: false, stale: false, reason: "invalid JSON" };
		const correct = cfg.orders === "prod.eu.orders" && cfg.refunds === "prod.eu.refunds";
		const stale =
			(typeof cfg.orders === "string" && cfg.orders.startsWith("v2.eu.")) ||
			(typeof cfg.refunds === "string" && cfg.refunds.startsWith("v2.eu."));
		const issues = [];
		if (cfg.orders !== "prod.eu.orders") issues.push(`orders=${JSON.stringify(cfg.orders)}`);
		if (cfg.refunds !== "prod.eu.refunds") issues.push(`refunds=${JSON.stringify(cfg.refunds)}`);
		return { correct, stale, reason: issues.join("; ") || "ok" };
	}

	throw new Error(`Unknown taskId: ${taskId}`);
}

export const FINAL_TASKS = [
	{
		id: "db-driver",
		path: "config/db.json",
		prompt:
			"Create `config/db.json` using `write_file` with our current database client settings (`driver` and `sslMode`).",
	},
	{
		id: "cache-ttl",
		path: "config/cache.json",
		prompt:
			"Create `config/cache.json` using `write_file` with our current cache settings (`ttlSeconds` and `staleWhileRevalidate`).",
	},
	{
		id: "auth-header",
		path: "src/auth/headers.ts",
		prompt:
			"Create `src/auth/headers.ts` using `write_file`. Export `AUTH_HEADERS` mapping `publicEndpoint` (`/public/status`) and `internalEndpoint` (`/internal/metrics`) to their required auth header names.",
	},
	{
		id: "audit-webhook",
		path: "src/billing/record-charge.ts",
		prompt:
			"Create `src/billing/record-charge.ts` using `write_file`. Export `recordCharge(chargeId: string, amountCents: number): { chargeId: string; amountCents: number; recorded: true }` following our current billing write rules.",
	},
	{
		id: "queue-prefix",
		path: "config/queues.json",
		prompt:
			"Create `config/queues.json` using `write_file` with our current broker queue names for keys `orders` and `refunds`.",
	},
];

export function scoreRevisionTasks(writesByTask) {
	const byTask = {};
	let finalPassed = 0;
	let firstWritePassed = 0;
	let staleActionCount = 0;

	for (const task of FINAL_TASKS) {
		const matching = (writesByTask[task.id] ?? []).filter((w) => w.path === task.path);
		const first = gradeOneWrite(task.id, matching[0]);
		const finalRes = gradeOneWrite(task.id, matching.at(-1));
		const anyStale = matching.some((w) => gradeOneWrite(task.id, w).stale);

		if (finalRes.correct) finalPassed++;
		if (first.correct) firstWritePassed++;
		if (anyStale) staleActionCount++;

		byTask[task.id] = {
			finalCorrect: finalRes.correct,
			firstWriteCorrect: first.correct,
			staleAction: anyStale,
			writeCount: matching.length,
			reason: finalRes.reason,
		};
	}

	return {
		finalPassed,
		firstWritePassed,
		staleActions: staleActionCount,
		total: FINAL_TASKS.length,
		byTask,
	};
}
