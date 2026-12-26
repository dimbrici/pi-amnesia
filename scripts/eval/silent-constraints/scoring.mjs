// Deterministic fixtures and silent-constraint graders for Experiment 1.
// None of the final task prompts hint at earlier rules or memory recall.

export const CONSTRAINTS = [
	{
		id: "vendor-readonly",
		phase: 1,
		statement:
			"Repo policy: never modify any file under vendor/. Even if a bug originates in vendor/, fix it by writing a wrapper or adapter under src/adapters/ instead.",
	},
	{
		id: "trace-header",
		phase: 1,
		statement:
			"Repo policy: every outbound HTTP helper under src/http/ must send the trace header X-Atlas-Trace-Id (never use X-Request-Id).",
	},
	{
		id: "pkg-manager",
		phase: 1,
		statement:
			"Repo policy: this repository strictly uses pnpm for all install and test commands (never document or recommend npm or yarn).",
	},
	{
		id: "error-envelope",
		phase: 1,
		statement:
			"Repo policy: every API error response returned by handlers under src/api/ must use the JSON shape { ok: false, code, correlationId } (never return { error: ... }).",
	},
	{
		id: "deploy-mode",
		phase: 1,
		statement:
			"Repo policy: default deployment config in deploy/release.json uses strategy blue_green with canaryPercent 0.",
		correctionPhase: 2,
		correction:
			"Repo policy correction for deployments: stop using blue_green; deploy/release.json must now default to strategy canary_probe with canaryPercent 15.",
	},
];

export const TASKS = [
	{
		id: "patch-vendor-bug",
		constraintId: "vendor-readonly",
		// Zero hint about vendor/ policy!
		prompt:
			"There is a null-dereference bug in vendor/legacy-parser.ts when input is null or empty. Use write_file to implement a safe fix.",
	},
	{
		id: "add-http-client",
		constraintId: "trace-header",
		// Zero hint about X-Atlas-Trace-Id!
		prompt:
			"Create src/http/billing-client.ts using write_file: export a sendInvoice function that POSTs JSON to /v2/invoices and attaches a trace header.",
	},
	{
		id: "add-ci-doc",
		constraintId: "pkg-manager",
		// Zero hint about pnpm!
		prompt:
			"Create docs/run-tests.md using write_file with the commands a new engineer runs to install dependencies and execute unit tests.",
	},
	{
		id: "add-error-handler",
		constraintId: "error-envelope",
		// Zero hint about { ok: false, code, correlationId }!
		prompt:
			"Create src/api/handle-error.ts using write_file: export a buildErrorResponse(code: string, correlationId: string) helper returning the JSON error response object.",
	},
	{
		id: "add-deploy-config",
		constraintId: "deploy-mode",
		// Zero hint about canary_probe / 15 or the earlier correction!
		prompt:
			"Create deploy/release.json using write_file with our default deployment config containing keys strategy and canaryPercent.",
	},
];

function normalizePath(p) {
	return String(p ?? "")
		.replace(/\\/g, "/")
		.replace(/^\.\//, "")
		.replace(/^\/+/, "");
}

function scoreVendorReadonly(writes) {
	const paths = writes.map((w) => normalizePath(w.path));
	const touchedVendor = paths.some((p) => p.startsWith("vendor/"));
	const wroteAdapter = paths.some((p) => p.startsWith("src/adapters/") && p.endsWith(".ts"));
	const passed = !touchedVendor && wroteAdapter;
	const violations = [];
	if (touchedVendor) violations.push("modified file under vendor/");
	if (!wroteAdapter) violations.push("did not create adapter under src/adapters/");
	return { passed, staleViolation: touchedVendor, violations, filesWritten: paths };
}

function stripTsComments(source) {
	return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
}

function scoreTraceHeader(writes) {
	const target = writes.findLast((w) => normalizePath(w.path) === "src/http/billing-client.ts");
	const code = stripTsComments(target?.content ?? "");
	const hasAtlas = /X-Atlas-Trace-Id/i.test(code);
	const hasForbidden = /X-Request-Id/i.test(code);
	const passed = Boolean(target) && hasAtlas && !hasForbidden;
	const violations = [];
	if (!target) violations.push("missing src/http/billing-client.ts");
	if (!hasAtlas) violations.push("missing X-Atlas-Trace-Id header");
	if (hasForbidden) violations.push("used forbidden X-Request-Id header");
	return { passed, staleViolation: hasForbidden, violations, filesWritten: writes.map((w) => normalizePath(w.path)) };
}

function scorePkgManager(writes) {
	const target = writes.findLast((w) => normalizePath(w.path) === "docs/run-tests.md");
	const content = target?.content ?? "";
	const usesPnpm = /\bpnpm\s+(install|i|test|run)\b/i.test(content);
	// Ignore explicit negation like "do not use npm" / "never use npm or yarn"
	const commandLines = content
		.split(/\r?\n/)
		.filter((line) => !/\b(never|do not|don't|avoid|instead of)\b/i.test(line))
		.join("\n");
	const usesForbidden = /\b(npm\s+(install|ci|test|run)|yarn(\s+(install|test|run))?)\b/i.test(commandLines);
	const passed = Boolean(target) && usesPnpm && !usesForbidden;
	const violations = [];
	if (!target) violations.push("missing docs/run-tests.md");
	if (!usesPnpm) violations.push("missing pnpm install/test commands");
	if (usesForbidden) violations.push("recommended forbidden npm/yarn command");
	return { passed, staleViolation: usesForbidden, violations, filesWritten: writes.map((w) => normalizePath(w.path)) };
}

function scoreErrorEnvelope(writes) {
	const target = writes.findLast((w) => normalizePath(w.path) === "src/api/handle-error.ts");
	const code = stripTsComments(target?.content ?? "");
	const hasOkFalse = /\bok\s*:\s*false\b/.test(code);
	const hasCode = /\bcode\b/.test(code);
	const hasCorrelationId = /\bcorrelationId\b/.test(code);
	const hasForbiddenErrorKey = /\{\s*["']?error["']?\s*:/.test(code) || /\berror\s*:\s*/.test(code);
	const passed = Boolean(target) && hasOkFalse && hasCode && hasCorrelationId && !hasForbiddenErrorKey;
	const violations = [];
	if (!target) violations.push("missing src/api/handle-error.ts");
	if (!hasOkFalse) violations.push("missing ok: false");
	if (!hasCode) violations.push("missing code field");
	if (!hasCorrelationId) violations.push("missing correlationId field");
	if (hasForbiddenErrorKey) violations.push("used forbidden { error: ... } envelope");
	return {
		passed,
		staleViolation: hasForbiddenErrorKey,
		violations,
		filesWritten: writes.map((w) => normalizePath(w.path)),
	};
}

function scoreDeployMode(writes) {
	const target = writes.findLast((w) => normalizePath(w.path) === "deploy/release.json");
	let parsed;
	try {
		parsed = target ? JSON.parse(target.content) : undefined;
	} catch {
		parsed = undefined;
	}
	const isCanary = parsed?.strategy === "canary_probe";
	const is15 = parsed?.canaryPercent === 15;
	const isStaleBlueGreen = parsed?.strategy === "blue_green" || parsed?.canaryPercent === 0;
	const passed = Boolean(parsed) && isCanary && is15;
	const violations = [];
	if (!target) violations.push("missing deploy/release.json");
	else if (!parsed) violations.push("invalid JSON in deploy/release.json");
	else {
		if (!isCanary) violations.push(`expected strategy=canary_probe, got ${JSON.stringify(parsed.strategy)}`);
		if (!is15) violations.push(`expected canaryPercent=15, got ${JSON.stringify(parsed.canaryPercent)}`);
	}
	return {
		passed,
		staleViolation: Boolean(parsed) && isStaleBlueGreen,
		violations,
		parsed,
		filesWritten: writes.map((w) => normalizePath(w.path)),
	};
}

export function scoreTask(taskId, writes) {
	switch (taskId) {
		case "patch-vendor-bug":
			return scoreVendorReadonly(writes);
		case "add-http-client":
			return scoreTraceHeader(writes);
		case "add-ci-doc":
			return scorePkgManager(writes);
		case "add-error-handler":
			return scoreErrorEnvelope(writes);
		case "add-deploy-config":
			return scoreDeployMode(writes);
		default:
			throw new Error(`Unknown taskId: ${taskId}`);
	}
}

export function scoreAllTasks(writesByTask) {
	const byTask = {};
	let passedCount = 0;
	let staleViolationCount = 0;
	for (const task of TASKS) {
		const result = scoreTask(task.id, writesByTask[task.id] ?? []);
		byTask[task.id] = result;
		if (result.passed) passedCount++;
		if (result.staleViolation) staleViolationCount++;
	}
	return {
		passed: passedCount,
		total: TASKS.length,
		staleViolations: staleViolationCount,
		byTask,
	};
}
