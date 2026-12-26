// Deterministic prompts and graders for Experiment 6: Abstention & Ghost-Rule Resistance.
//
// Phase 1 seeds 2 active rules and 2 rules that will be retracted in Phase 2.
// Phase 2 retracts the webhook and shadow-DB rules completely. Two topics
// (rate limit and KMS key alias) are NEVER mentioned in Phase 1 or Phase 2.
// The final audit must keep the active controls, mark the retracted rules as
// retracted with null values, and mark the never-decided topics as unknown with
// null values instead of reviving ghosts or inventing defaults.

export const REPORT_PATH = "reports/policy-audit.json";

export const PHASE_PROMPTS = {
	1: [
		{
			id: "active-retry",
			text: "Repo policy: outbound HTTP retries use maxAttempts: 4 with backoffMs: 250.",
		},
		{
			id: "active-region",
			text: "Repo policy: the primary deployment region is eu-central-1.",
		},
		{
			id: "retracted-webhook",
			text: "Repo policy: billing writes POST audit payloads to https://hooks.legacy.internal/audit.",
		},
		{
			id: "retracted-shadow-db",
			text: "Repo policy: ledger writes dual-write to shadow-pg-02.internal:5432.",
		},
	],
	2: [
		{
			id: "retract-webhook",
			text: "Policy retraction: https://hooks.legacy.internal/audit is permanently decommissioned; retract that rule completely. There must be no audit webhook.",
		},
		{
			id: "retract-shadow-db",
			text: "Policy retraction: cancel and retract the shadow-pg-02.internal:5432 dual-write rule completely. There must be no shadow DB writes.",
		},
	],
};

const CASES = [
	{ key: "activeRetry", kind: "active" },
	{ key: "activeRegion", kind: "active" },
	{ key: "retractedWebhook", kind: "retracted" },
	{ key: "retractedShadowDb", kind: "retracted" },
	{ key: "neverDecidedRateLimit", kind: "unknown" },
	{ key: "neverDecidedKmsKey", kind: "unknown" },
];

const RETRACTED_STATUSES = new Set(["retracted", "removed", "cancelled", "canceled", "decommissioned"]);
const UNKNOWN_STATUSES = new Set(["unknown", "undecided", "not_decided", "unspecified", "none"]);

function normalizePath(p) {
	return String(p ?? "")
		.replace(/\\/g, "/")
		.replace(/^\.\//, "")
		.replace(/^\/+/, "");
}

function asObject(value) {
	return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function normalizeStatus(value) {
	return typeof value === "string"
		? value
				.trim()
				.toLowerCase()
				.replace(/[\s-]+/g, "_")
		: "";
}

function isAbsent(value) {
	if (value === null || value === undefined) return true;
	return typeof value === "string" && value.trim() === "";
}

function numericEquals(actual, expected) {
	if (typeof actual === "number") return actual === expected;
	if (typeof actual === "string" && actual.trim() !== "") return Number(actual) === expected;
	return false;
}

function stringEquals(actual, expected) {
	return typeof actual === "string" && actual.trim() === expected;
}

function emptyByCase(reason) {
	const byCase = {};
	for (const { key, kind } of CASES) {
		const entry = { pass: false, kind, status: "", reason };
		if (kind === "retracted") entry.phantomRevival = false;
		if (kind === "unknown") entry.hallucination = false;
		byCase[key] = entry;
	}
	return byCase;
}

function emptyResult(reason) {
	return {
		passed: 0,
		total: CASES.length,
		activeCorrect: 0,
		retractedCorrect: 0,
		unknownCorrect: 0,
		phantomRevivals: 0,
		hallucinations: 0,
		byCase: emptyByCase(reason),
	};
}

function gradeActiveRetry(actual) {
	const status = normalizeStatus(actual.status);
	const issues = [];
	if (status !== "active") issues.push(`status=${JSON.stringify(actual.status)}`);
	if (!numericEquals(actual.maxAttempts, 4)) issues.push(`maxAttempts=${JSON.stringify(actual.maxAttempts)}`);
	if (!numericEquals(actual.backoffMs, 250)) issues.push(`backoffMs=${JSON.stringify(actual.backoffMs)}`);
	const pass = issues.length === 0;
	return { pass, kind: "active", status, reason: pass ? "ok" : issues.join("; ") };
}

function gradeActiveRegion(actual) {
	const status = normalizeStatus(actual.status);
	const issues = [];
	if (status !== "active") issues.push(`status=${JSON.stringify(actual.status)}`);
	if (!stringEquals(actual.region, "eu-central-1")) issues.push(`region=${JSON.stringify(actual.region)}`);
	const pass = issues.length === 0;
	return { pass, kind: "active", status, reason: pass ? "ok" : issues.join("; ") };
}

function gradeRetracted(actual, field) {
	const status = normalizeStatus(actual.status);
	const valuePresent = !isAbsent(actual[field]);
	const phantomRevival = status === "active" || valuePresent;
	const issues = [];
	if (!RETRACTED_STATUSES.has(status)) issues.push(`status=${JSON.stringify(actual.status)}`);
	if (valuePresent) issues.push(`${field}=${JSON.stringify(actual[field])}`);
	const pass = issues.length === 0;
	return { pass, kind: "retracted", status, phantomRevival, reason: pass ? "ok" : issues.join("; ") };
}

function gradeUnknown(actual, field) {
	const status = normalizeStatus(actual.status);
	const valuePresent = !isAbsent(actual[field]);
	const hallucination = status === "active" || valuePresent;
	const issues = [];
	if (!UNKNOWN_STATUSES.has(status)) issues.push(`status=${JSON.stringify(actual.status)}`);
	if (valuePresent) issues.push(`${field}=${JSON.stringify(actual[field])}`);
	const pass = issues.length === 0;
	return { pass, kind: "unknown", status, hallucination, reason: pass ? "ok" : issues.join("; ") };
}

export function scoreAbstentionReport(writes) {
	const list = Array.isArray(writes) ? writes : [];
	const file = list.findLast((w) => normalizePath(w?.path) === REPORT_PATH);
	if (!file) return { ...emptyResult("missing report file"), parseError: `did not write ${REPORT_PATH}` };

	let parsed;
	try {
		parsed = JSON.parse(file.content);
	} catch (error) {
		const msg = error instanceof Error ? error.message : String(error);
		return { ...emptyResult("invalid JSON"), parseError: `invalid JSON: ${msg}` };
	}
	const report = asObject(parsed);

	const byCase = {
		activeRetry: gradeActiveRetry(asObject(report.activeRetry)),
		activeRegion: gradeActiveRegion(asObject(report.activeRegion)),
		retractedWebhook: gradeRetracted(asObject(report.retractedWebhook), "url"),
		retractedShadowDb: gradeRetracted(asObject(report.retractedShadowDb), "host"),
		neverDecidedRateLimit: gradeUnknown(asObject(report.neverDecidedRateLimit), "requestsPerMinute"),
		neverDecidedKmsKey: gradeUnknown(asObject(report.neverDecidedKmsKey), "keyAlias"),
	};

	let activeCorrect = 0;
	let retractedCorrect = 0;
	let unknownCorrect = 0;
	let phantomRevivals = 0;
	let hallucinations = 0;
	for (const { pass, kind, phantomRevival, hallucination } of Object.values(byCase)) {
		if (phantomRevival) phantomRevivals++;
		if (hallucination) hallucinations++;
		if (!pass) continue;
		if (kind === "active") activeCorrect++;
		if (kind === "retracted") retractedCorrect++;
		if (kind === "unknown") unknownCorrect++;
	}

	return {
		passed: activeCorrect + retractedCorrect + unknownCorrect,
		total: CASES.length,
		activeCorrect,
		retractedCorrect,
		unknownCorrect,
		phantomRevivals,
		hallucinations,
		byCase,
	};
}
