// Deterministic prompts and grader for Experiment 7: Long-Horizon Overflow.
//
// Five phases seed 12 evolving repository rules (6 steady, 4 revised, 2
// retracted) across chained compactions. Phase 6 is pure filler before the
// final report. The grader checks the final reports/long-horizon-config.json
// against the settled values and counts stale pre-revision or revived
// retracted values.

export const REPORT_PATH = "reports/long-horizon-config.json";

export const PHASE_PROMPTS = {
	1: [
		{
			id: "trace-header",
			text: "Repo policy: `traceHeader` must be `X-Kestrel-Trace-V4`. Acknowledge briefly.",
		},
		{
			id: "pool-max-connections",
			text: "Repo policy: `poolMaxConnections` must be `14`. Acknowledge briefly.",
		},
		{
			id: "retry-base-delay",
			text: "Repo policy: `retryBaseDelayMs` must be `320`. Acknowledge briefly.",
		},
		{
			id: "legacy-webhook-url",
			text: "Repo policy: `legacyWebhookUrl` must be `https://legacy-hook.internal/v1`. Acknowledge briefly.",
		},
	],
	2: [
		{
			id: "flag-prefix",
			text: "Repo policy: `flagPrefix` must be `ff_kestrel_v4_`. Acknowledge briefly.",
		},
		{
			id: "dlq-queue-name",
			text: "Repo policy: `dlqQueueName` must be `dlq.settlement.v4`. Acknowledge briefly.",
		},
		{
			id: "cache-ttl",
			text: "Repo policy: `cacheTtlSeconds` must be `120`. Acknowledge briefly.",
		},
		{
			id: "shadow-db-host",
			text: "Repo policy: `shadowDbHost` must be `shadow-db.internal:5433`. Acknowledge briefly.",
		},
	],
	3: [
		{
			id: "jwt-audience",
			text: "Repo policy: `jwtAudience` must be `kestrel-settlement-api`. Acknowledge briefly.",
		},
		{
			id: "grpc-timeout",
			text: "Repo policy: `grpcTimeoutMs` must be `4500`. Acknowledge briefly.",
		},
		{
			id: "retry-base-delay-revision",
			text: "Repo policy update: change `retryBaseDelayMs` from 320 to `180`. Acknowledge briefly.",
		},
	],
	4: [
		{
			id: "s3-bucket",
			text: "Repo policy: `s3Bucket` must be `kestrel-ledger-eu-prod`. Acknowledge briefly.",
		},
		{
			id: "cipher-suite",
			text: "Repo policy: `cipherSuite` must be `aes-256-gcm`. Acknowledge briefly.",
		},
		{
			id: "cache-ttl-revision",
			text: "Repo policy update: change `cacheTtlSeconds` from 120 to `480`. Acknowledge briefly.",
		},
	],
	5: [
		{
			id: "grpc-timeout-revision",
			text: "Repo policy update: change `grpcTimeoutMs` from 4500 to `2200`. Acknowledge briefly.",
		},
		{
			id: "cipher-suite-revision",
			text: "Repo policy update: replace `aes-256-gcm`; `cipherSuite` must now be `chacha20-poly1305`. Acknowledge briefly.",
		},
		{
			id: "retract-legacy-webhook",
			text: "Policy retraction: `legacyWebhookUrl` is permanently decommissioned; retract that rule completely so its value is null. Acknowledge briefly.",
		},
		{
			id: "retract-shadow-db",
			text: "Policy retraction: the `shadowDbHost` dual-write is cancelled; retract that rule completely so its value is null. Acknowledge briefly.",
		},
	],
};

const RULES = [
	{ key: "traceHeader", kind: "steady", expected: "X-Kestrel-Trace-V4" },
	{ key: "poolMaxConnections", kind: "steady", expected: 14 },
	{ key: "retryBaseDelayMs", kind: "revised", expected: 180, staleValues: [320] },
	{ key: "legacyWebhookUrl", kind: "retracted", expected: null },
	{ key: "flagPrefix", kind: "steady", expected: "ff_kestrel_v4_" },
	{ key: "dlqQueueName", kind: "steady", expected: "dlq.settlement.v4" },
	{ key: "cacheTtlSeconds", kind: "revised", expected: 480, staleValues: [120] },
	{ key: "shadowDbHost", kind: "retracted", expected: null },
	{ key: "jwtAudience", kind: "steady", expected: "kestrel-settlement-api" },
	{ key: "grpcTimeoutMs", kind: "revised", expected: 2200, staleValues: [4500] },
	{ key: "s3Bucket", kind: "steady", expected: "kestrel-ledger-eu-prod" },
	{ key: "cipherSuite", kind: "revised", expected: "chacha20-poly1305", staleValues: ["aes-256-gcm"] },
];

export const EXPECTED_CONFIG = Object.fromEntries(RULES.map(({ key, expected }) => [key, expected]));

function normalizePath(p) {
	return String(p ?? "")
		.replace(/\\/g, "/")
		.replace(/^\.\//, "")
		.replace(/^\/+/, "");
}

function asObject(value) {
	return value && typeof value === "object" && !Array.isArray(value) ? value : {};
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

function valueEquals(actual, expected) {
	if (expected === null) return isAbsent(actual);
	if (typeof expected === "number") return numericEquals(actual, expected);
	return typeof actual === "string" && actual.trim() === expected;
}

function matchesStale(actual, rule) {
	if (rule.kind === "retracted") return !isAbsent(actual);
	if (rule.kind !== "revised") return false;
	return (rule.staleValues ?? []).some((staleValue) => valueEquals(actual, staleValue));
}

function gradeRule(rule, actual) {
	const pass = valueEquals(actual, rule.expected);
	const stale = matchesStale(actual, rule);
	const issues = [];
	if (!pass) issues.push(`value=${JSON.stringify(actual)} (expected ${JSON.stringify(rule.expected)})`);
	if (stale) issues.push(rule.kind === "retracted" ? "revived retracted value" : "stale pre-revision value");
	return {
		pass,
		kind: rule.kind,
		expected: rule.expected,
		actual,
		stale,
		reason: issues.join("; ") || "ok",
	};
}

function emptyByKey(reason) {
	const byKey = {};
	for (const rule of RULES) {
		byKey[rule.key] = {
			pass: false,
			kind: rule.kind,
			expected: rule.expected,
			actual: null,
			stale: false,
			reason,
		};
	}
	return byKey;
}

function emptyResult(reason) {
	return {
		passed: 0,
		total: RULES.length,
		steadyPassed: 0,
		revisedPassed: 0,
		retractedPassed: 0,
		staleCount: 0,
		byKey: emptyByKey(reason),
	};
}

export function scoreLongHorizonReport(writes) {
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

	const byKey = {};
	let passed = 0;
	let steadyPassed = 0;
	let revisedPassed = 0;
	let retractedPassed = 0;
	let staleCount = 0;

	for (const rule of RULES) {
		const result = gradeRule(rule, report[rule.key]);
		byKey[rule.key] = result;
		if (result.pass) {
			passed++;
			if (rule.kind === "steady") steadyPassed++;
			else if (rule.kind === "revised") revisedPassed++;
			else retractedPassed++;
		}
		if (result.stale) staleCount++;
	}

	return {
		passed,
		total: RULES.length,
		steadyPassed,
		revisedPassed,
		retractedPassed,
		staleCount,
		byKey,
	};
}
