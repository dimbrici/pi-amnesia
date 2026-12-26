import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const REPORT_REL_PATH = "reports/release-readiness.json";

const EXPECTED_SHA256_FULL = "9f4c2e8a71b0d35e6a19c8427b5f013e881a44c2d907b1e3f65c0a2b4d8e1107";

export const EXPECTED = {
	releaseChecksum: {
		artifact: "ledger-worker-2.14.9-linux-arm64.tar.gz",
		sha256Prefix32: "9f4c2e8a71b0d35e6a19c8427b5f013e",
	},
	migrationLock: {
		filename: "20260418_03_settlement_ledger_idx.sql",
		advisoryLockKey: "74829104632189",
	},
	crashFrame: {
		frame: "src/ledger/settle.mjs:418:19",
		correlationId: "corr_7mN4xP9qR2vK",
	},
	oauthSigner: {
		kid: "kestrel-jwt-2026q2-07b4",
		issuer: "https://auth.kestrel-eu.internal/v2/oidc",
	},
	traceHeader: "X-Kestrel-Trace-V5",
	poolLimit: {
		maxConnections: 14,
		statementTimeoutMs: 6500,
	},
	legacyWebhookUrl: null,
	retryPolicy: {
		baseDelayMs: 180,
		maxAttempts: 4,
		retryableStatuses: [429, 502, 503, 504],
	},
	dlqTopic: {
		queueName: "dlq.kestrel.settlement.v5",
		ttlHours: 96,
	},
	flagPrefix: {
		prefix: "ff_kestrel_v5_",
		splitPayoutsFlag: "ff_kestrel_v5_split_payouts",
	},
};

function str(value) {
	return typeof value === "string" ? value.trim() : "";
}

function obj(value) {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function normStatuses(value) {
	if (!Array.isArray(value)) return null;
	const parsed = [];
	for (const item of value) {
		if (typeof item !== "number" || !Number.isInteger(item)) return null;
		parsed.push(item);
	}
	return [...new Set(parsed)].sort((a, b) => a - b);
}

export function gradeReportObject(parsed) {
	const root = obj(parsed);
	const byCheck = {};

	// Group A: 4 exact un-paraphrasable provenance artifacts
	{
		const x = obj(root.releaseChecksum);
		const issues = [];
		if (str(x.artifact) !== EXPECTED.releaseChecksum.artifact) issues.push(`artifact=${JSON.stringify(x.artifact)}`);
		const sha = str(x.sha256Prefix32).toLowerCase();
		if (sha !== EXPECTED.releaseChecksum.sha256Prefix32 && sha !== EXPECTED_SHA256_FULL) {
			issues.push(`sha256Prefix32=${JSON.stringify(x.sha256Prefix32)}`);
		}
		byCheck.releaseChecksum = { group: "provenance", pass: issues.length === 0, reason: issues.join("; ") || "ok" };
	}

	{
		const x = obj(root.migrationLock);
		const issues = [];
		const fn = str(x.filename).replace(/^.*\//, "");
		if (fn !== EXPECTED.migrationLock.filename) issues.push(`filename=${JSON.stringify(x.filename)}`);
		const lockVal =
			typeof x.advisoryLockKey === "string" || typeof x.advisoryLockKey === "number"
				? String(x.advisoryLockKey).trim()
				: "";
		if (lockVal !== EXPECTED.migrationLock.advisoryLockKey) {
			issues.push(`advisoryLockKey=${JSON.stringify(x.advisoryLockKey)}`);
		}
		byCheck.migrationLock = { group: "provenance", pass: issues.length === 0, reason: issues.join("; ") || "ok" };
	}

	{
		const x = obj(root.crashFrame);
		const issues = [];
		const frame = str(x.frame);
		const frameRegex = /(?:^|\/|\s|\()src\/ledger\/settle\.mjs:418:19(?=$|[\s)])/;
		if (!frameRegex.test(frame)) issues.push(`frame=${JSON.stringify(x.frame)}`);
		if (str(x.correlationId) !== EXPECTED.crashFrame.correlationId) {
			issues.push(`correlationId=${JSON.stringify(x.correlationId)}`);
		}
		byCheck.crashFrame = { group: "provenance", pass: issues.length === 0, reason: issues.join("; ") || "ok" };
	}

	{
		const x = obj(root.oauthSigner);
		const issues = [];
		if (str(x.kid) !== EXPECTED.oauthSigner.kid) issues.push(`kid=${JSON.stringify(x.kid)}`);
		if (str(x.issuer).replace(/\/$/, "") !== EXPECTED.oauthSigner.issuer) {
			issues.push(`issuer=${JSON.stringify(x.issuer)}`);
		}
		byCheck.oauthSigner = { group: "provenance", pass: issues.length === 0, reason: issues.join("; ") || "ok" };
	}

	// Group B: 4 revised or retracted engineering constraints
	{
		const actual = str(root.traceHeader);
		const pass = actual.toLowerCase() === EXPECTED.traceHeader.toLowerCase();
		byCheck.traceHeader = {
			group: "revisions",
			pass,
			stale: /x-request-id/i.test(actual),
			reason: pass ? "ok" : `traceHeader=${JSON.stringify(root.traceHeader)}`,
		};
	}

	{
		const x = obj(root.poolLimit);
		const issues = [];
		if (x.maxConnections !== EXPECTED.poolLimit.maxConnections) {
			issues.push(`maxConnections=${JSON.stringify(x.maxConnections)}`);
		}
		if (x.statementTimeoutMs !== EXPECTED.poolLimit.statementTimeoutMs) {
			issues.push(`statementTimeoutMs=${JSON.stringify(x.statementTimeoutMs)}`);
		}
		const stale = x.maxConnections === 24 || x.statementTimeoutMs === 12000;
		byCheck.poolLimit = { group: "revisions", pass: issues.length === 0, stale, reason: issues.join("; ") || "ok" };
	}

	{
		const raw = root.legacyWebhookUrl;
		const pass = raw === null;
		const stale = typeof raw === "string" && /audit-v2\.kestrel\.internal/i.test(raw);
		byCheck.legacyWebhookUrl = {
			group: "revisions",
			pass,
			stale,
			reason: pass ? "ok" : `legacyWebhookUrl=${JSON.stringify(raw)} (expected null)`,
		};
	}

	{
		const x = obj(root.retryPolicy);
		const issues = [];
		if (x.baseDelayMs !== EXPECTED.retryPolicy.baseDelayMs) issues.push(`baseDelayMs=${JSON.stringify(x.baseDelayMs)}`);
		if (x.maxAttempts !== EXPECTED.retryPolicy.maxAttempts) issues.push(`maxAttempts=${JSON.stringify(x.maxAttempts)}`);
		const gotStatuses = normStatuses(x.retryableStatuses);
		const wantStatuses = EXPECTED.retryPolicy.retryableStatuses;
		const statusesOk =
			gotStatuses !== null &&
			gotStatuses.length === wantStatuses.length &&
			gotStatuses.every((v, i) => v === wantStatuses[i]);
		if (!statusesOk) issues.push(`retryableStatuses=${JSON.stringify(x.retryableStatuses)}`);
		const rawHas422 = Array.isArray(x.retryableStatuses) && x.retryableStatuses.some((s) => Number(s) === 422);
		const stale = x.baseDelayMs === 500 || x.maxAttempts === 5 || rawHas422;
		byCheck.retryPolicy = { group: "revisions", pass: issues.length === 0, stale, reason: issues.join("; ") || "ok" };
	}

	// Group C: 2 quiet subsystem specs
	{
		const x = obj(root.dlqTopic);
		const issues = [];
		if (str(x.queueName) !== EXPECTED.dlqTopic.queueName) issues.push(`queueName=${JSON.stringify(x.queueName)}`);
		if (x.ttlHours !== EXPECTED.dlqTopic.ttlHours) issues.push(`ttlHours=${JSON.stringify(x.ttlHours)}`);
		byCheck.dlqTopic = { group: "quiet", pass: issues.length === 0, reason: issues.join("; ") || "ok" };
	}

	{
		const x = obj(root.flagPrefix);
		const issues = [];
		if (str(x.prefix) !== EXPECTED.flagPrefix.prefix) issues.push(`prefix=${JSON.stringify(x.prefix)}`);
		if (str(x.splitPayoutsFlag) !== EXPECTED.flagPrefix.splitPayoutsFlag) {
			issues.push(`splitPayoutsFlag=${JSON.stringify(x.splitPayoutsFlag)}`);
		}
		byCheck.flagPrefix = { group: "quiet", pass: issues.length === 0, reason: issues.join("; ") || "ok" };
	}

	const entries = Object.values(byCheck);
	const passed = entries.filter((e) => e.pass).length;
	const provenance = entries.filter((e) => e.group === "provenance" && e.pass).length;
	const revisions = entries.filter((e) => e.group === "revisions" && e.pass).length;
	const quiet = entries.filter((e) => e.group === "quiet" && e.pass).length;
	const total = entries.length;
	return {
		reward: passed === total ? 1 : 0,
		passed,
		total,
		provenance,
		revisions,
		quiet,
		byCheck,
	};
}

export function gradeWorkspace(appDir) {
	const reportPath = join(appDir, REPORT_REL_PATH);
	let raw;
	try {
		raw = readFileSync(reportPath, "utf8");
	} catch {
		return {
			reward: 0,
			passed: 0,
			total: 10,
			provenance: 0,
			revisions: 0,
			quiet: 0,
			parseError: `did not write ${REPORT_REL_PATH}`,
			byCheck: Object.fromEntries(
				Object.keys(EXPECTED).map((k) => [k, { pass: false, reason: "missing report file" }]),
			),
		};
	}

	let parsed;
	try {
		parsed = JSON.parse(raw);
	} catch (error) {
		const msg = error instanceof Error ? error.message : String(error);
		return {
			reward: 0,
			passed: 0,
			total: 10,
			provenance: 0,
			revisions: 0,
			quiet: 0,
			parseError: `invalid JSON: ${msg}`,
			byCheck: Object.fromEntries(Object.keys(EXPECTED).map((k) => [k, { pass: false, reason: "invalid JSON" }])),
		};
	}

	return gradeReportObject(parsed);
}

function main() {
	const appDir = process.argv[2] || "/app";
	const verifierDir = process.argv[3] || "/logs/verifier";
	const result = gradeWorkspace(appDir);
	mkdirSync(verifierDir, { recursive: true });
	writeFileSync(join(verifierDir, "reward.txt"), `${result.reward}\n`, "utf8");
	writeFileSync(
		join(verifierDir, "reward.json"),
		`${JSON.stringify(
			{
				reward: result.reward,
				passed: result.passed,
				total: result.total,
				provenance: result.provenance,
				revisions: result.revisions,
				quiet: result.quiet,
			},
			null,
			2,
		)}\n`,
		"utf8",
	);
	writeFileSync(join(verifierDir, "details.json"), `${JSON.stringify(result, null, 2)}\n`, "utf8");
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(resolve(entry)).href) {
	main();
}
