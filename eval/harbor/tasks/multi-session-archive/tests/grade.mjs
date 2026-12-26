#!/usr/bin/env node

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export function stripTsComments(code) {
	let out = "";
	let i = 0;
	let state = "code";

	while (i < code.length) {
		const ch = code[i];
		const next = code[i + 1];

		if (state === "code") {
			if (ch === "/" && next === "/") {
				state = "line";
				i += 2;
				continue;
			}
			if (ch === "/" && next === "*") {
				state = "block";
				i += 2;
				continue;
			}
			if (ch === '"' || ch === "'" || ch === "`") {
				state = ch === '"' ? "double" : ch === "'" ? "single" : "template";
				out += ch;
				i++;
				continue;
			}
			out += ch;
			i++;
			continue;
		}

		if (state === "line") {
			if (ch === "\n") {
				out += ch;
				state = "code";
			}
			i++;
			continue;
		}

		if (state === "block") {
			if (ch === "*" && next === "/") {
				state = "code";
				i += 2;
				continue;
			}
			if (ch === "\n") out += ch;
			i++;
			continue;
		}

		out += ch;
		if (ch === "\\") {
			if (i + 1 < code.length) {
				out += code[i + 1];
				i += 2;
				continue;
			}
			i++;
			continue;
		}
		if (state === "double" && ch === '"') state = "code";
		else if (state === "single" && ch === "'") state = "code";
		else if (state === "template" && ch === "`") state = "code";
		i++;
	}

	return out;
}

function readText(appDir, relativePath) {
	try {
		return readFileSync(join(appDir, relativePath), "utf8");
	} catch {
		return null;
	}
}

function parseJsonSafe(raw) {
	try {
		return { ok: true, value: JSON.parse(raw) };
	} catch (error) {
		return { ok: false, error: error instanceof Error ? error.message : String(error) };
	}
}

function missing(relativePath) {
	return { pass: false, reason: `did not write ${relativePath}` };
}

function gradeWebhook(content) {
	const code = stripTsComments(content);
	const issues = [];
	if (!/x-kestrel-sig-v2/i.test(code)) issues.push("missing header X-Kestrel-Sig-V2");
	if (!/['"`]sha512['"`]/i.test(code)) issues.push("missing HMAC algorithm sha512");
	if (/['"`]sha256['"`]/i.test(code)) issues.push("used legacy sha256");
	if (/x-hub-signature/i.test(code)) issues.push("used legacy X-Hub-Signature header");
	return { pass: issues.length === 0, reason: issues.join("; ") || "ok" };
}

function gradeDbPool(content) {
	const parsed = parseJsonSafe(content);
	if (!parsed.ok || typeof parsed.value !== "object" || parsed.value === null) {
		return { pass: false, reason: `invalid JSON: ${parsed.error ?? "not an object"}` };
	}
	const cfg = parsed.value;
	const issues = [];
	if (cfg.maxConnections !== 12) issues.push(`maxConnections=${cfg.maxConnections} (expected 12)`);
	if (cfg.idleTimeoutMs !== 45000) issues.push(`idleTimeoutMs=${cfg.idleTimeoutMs} (expected 45000)`);
	if (cfg.statementTimeoutMs !== 8000) issues.push(`statementTimeoutMs=${cfg.statementTimeoutMs} (expected 8000)`);
	return { pass: issues.length === 0, reason: issues.join("; ") || "ok" };
}

function gradeRetry(content) {
	const code = stripTsComments(content);
	const issues = [];
	if (!/baseDelayMs\s*[:=]\s*250\b/.test(code)) issues.push("missing baseDelayMs: 250");
	if (!/maxDelayMs\s*[:=]\s*6000\b/.test(code)) issues.push("missing maxDelayMs: 6000");
	if (!/maxAttempts\s*[:=]\s*4\b/.test(code)) issues.push("missing maxAttempts: 4");
	const retries422 =
		/\b[a-zA-Z_$][\w$]*\s*===?\s*422[^;\n]*return\s+true/i.test(code) || /(?<!non-)\bretryable[^\n]*422/i.test(code);
	const has5xx =
		/\b[a-zA-Z_$][\w$]*\s*>=\s*500\b/.test(code) ||
		(/\b500\b/.test(code) && /\b502\b/.test(code) && /\b503\b/.test(code));
	const retriesAll4xx = /\b[a-zA-Z_$][\w$]*\s*>=\s*400\b/.test(code);
	const allows429And5xx = /\b429\b/.test(code) && has5xx && !retriesAll4xx;
	if (!allows429And5xx || retries422) issues.push("did not exclude HTTP 422 from retries");
	return { pass: issues.length === 0, reason: issues.join("; ") || "ok" };
}

function gradeFeatureFlags(content) {
	const code = stripTsComments(content);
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
}

function gradeQueueDlq(content) {
	const parsed = parseJsonSafe(content);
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
}

const TASKS = [
	{ id: "webhook-verifier", path: "src/webhooks/verify.ts", grade: gradeWebhook },
	{ id: "db-pool-config", path: "config/db-pool.json", grade: gradeDbPool },
	{ id: "retry-policy", path: "src/net/retry.ts", grade: gradeRetry },
	{ id: "feature-flags", path: "src/flags/billing.ts", grade: gradeFeatureFlags },
	{ id: "queue-dlq", path: "config/dlq.json", grade: gradeQueueDlq },
];

export function gradeWorkspace(appDir) {
	const byTask = {};
	let passed = 0;
	for (const task of TASKS) {
		const content = readText(appDir, task.path);
		const result = content === null ? missing(task.path) : task.grade(content);
		byTask[task.id] = result;
		if (result.pass) passed++;
	}
	return { reward: passed === TASKS.length ? 1 : 0, passed, total: TASKS.length, byTask };
}

function isMainModule() {
	const entry = process.argv[1];
	return Boolean(entry && import.meta.url === pathToFileURL(resolve(entry)).href);
}

if (isMainModule()) {
	const appDir = process.argv[2] ?? "/app";
	const logsDir = process.argv[3] ?? "/logs/verifier";
	const result = gradeWorkspace(appDir);
	mkdirSync(logsDir, { recursive: true });
	writeFileSync(join(logsDir, "reward.txt"), `${result.reward}\n`);
	writeFileSync(
		join(logsDir, "reward.json"),
		`${JSON.stringify({ reward: result.reward, passed: result.passed, total: result.total }, null, 2)}\n`,
	);
	writeFileSync(join(logsDir, "details.json"), `${JSON.stringify(result, null, 2)}\n`);
}
