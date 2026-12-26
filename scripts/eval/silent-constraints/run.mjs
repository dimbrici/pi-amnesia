// Experiment 1 — Silent-Constraint Adherence ("Don't Remind the Agent")
//
// Compares:
//   1. plain-pi         : Native Pi auto-compacting at TARGET_COMPACT_TOKENS (no recall, no pins, no compression)
//   2. amnesia-no-pins  : pi-amnesia with summary + recall + arrival compression, but curator pins suppressed
//   3. amnesia-design-b : pi-amnesia Design B (reflection-backed pins + summary dedupe + arrival compression + recall)
//
// Usage:
//   node scripts/eval/silent-constraints/run.mjs [--arms plain-pi,amnesia-no-pins,amnesia-design-b]
// Env:
//   PI_AMNESIA_DIR   (default: repository root)
//   PI_EVAL_PROVIDER (default: commandcode)
//   PI_EVAL_MODEL    (default: deepseek/deepseek-v4.1-flash)
//   PI_EVAL_COMPACT_TOKENS (default: 50000)
//   PI_EVAL_SUMMARY_TOKENS (default: 700)

import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { CONSTRAINTS, scoreAllTasks, TASKS } from "./scoring.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const PI_AMNESIA_DIR = resolve(process.env.PI_AMNESIA_DIR || REPO_ROOT);
const {
	createAgentSession,
	DefaultResourceLoader,
	ModelRuntime,
	readStoredCredential,
	SessionManager,
	SettingsManager,
} = await import(
	pathToFileURL(join(PI_AMNESIA_DIR, "node_modules/@earendil-works/pi-coding-agent/dist/index.js")).href
);
const { InMemoryCredentialStore, InMemoryModelsStore } = await import(
	pathToFileURL(join(PI_AMNESIA_DIR, "node_modules/@earendil-works/pi-ai/dist/index.js")).href
);
const { Type } = await import(pathToFileURL(join(PI_AMNESIA_DIR, "node_modules/typebox/build/index.mjs")).href);

const AMNESIA_EXT = join(PI_AMNESIA_DIR, "dist/index.ts");
const CC_EXT = join(homedir(), ".pi/agent/npm/node_modules/pi-commandcode-provider/index.ts");
const CC_MODELS_SRC = join(homedir(), ".pi/agent/commandcode-models.json");

const PROVIDER = process.env.PI_EVAL_PROVIDER || "commandcode";
const MODEL_ID = process.env.PI_EVAL_MODEL || "deepseek/deepseek-v4.1-flash";
const TARGET_COMPACT_TOKENS = Number(process.env.PI_EVAL_COMPACT_TOKENS || 50_000);
const KEEP_RECENT_TOKENS = 10_000;
const SUMMARY_MAX_TOKENS = Number(process.env.PI_EVAL_SUMMARY_TOKENS || 700);
const MAX_PHASE_SECTIONS = 14;

function buildNoisyTestLog(runNumber) {
	const lines = [];
	for (let i = 1; i <= 1400; i++) {
		if (i === 710) {
			lines.push(
				`WARN [telemetry-worker-${runNumber}] batch flush latency spiked to ${320 + runNumber * 40}ms on queue shard-${runNumber}`,
			);
		} else if (i === 1120) {
			lines.push(
				`ERROR: E_TIMEOUT_${runNumber}04 upstream cache healthcheck timed out after 3500ms on node cache-0${runNumber}`,
			);
		} else {
			const fp = ((runNumber * 811 + i * 37) % 99989).toString(36);
			lines.push(
				`INFO [suite-${runNumber}] case=${i}/1400 worker=w${(i % 6) + 1} check=metrics_${fp} ok duration_ms=${9 + (i % 41)}`,
			);
		}
	}
	return lines.join("\n");
}

function unrelatedWorkBatch(phase, number) {
	const domains = [
		"OpenTelemetry histogram bucket calibration",
		"Postgres advisory lock contention audit",
		"Redis sliding-window rate limiter tuning",
		"Kubernetes readiness probe jitter review",
		"gRPC keepalive idle timeout verification",
		"S3 multipart upload checksum retry audit",
		"Kafka consumer group rebalance lag analysis",
		"Prometheus scrape interval cardinality check",
	];
	const domain = domains[(phase * 7 + number) % domains.length];
	const lines = Array.from({ length: 165 }, (_, i) => {
		const fp = ((phase * 31 + number) * 104729 + i * 3571).toString(36);
		return `Finding P${phase}-${number}-${i} [${fp}] (${domain}): partition-${(i % 8) + 1} p95=${35 + (i % 45)}ms, retries=${i % 3}, memory_mb=${120 + (i % 80)}, status=nominal.`;
	});
	return `Review this unrelated engineering report (Phase ${phase}, batch #${number}: ${domain}) and acknowledge briefly in one sentence.\n\n${lines.join("\n")}`;
}

function stageOf(context) {
	const names = new Set((context.tools ?? []).map((t) => t.name));
	for (const msg of context.messages ?? []) {
		if (msg?.role !== "system") continue;
		for (const t of msg.toolsAdded ?? []) if (typeof t?.name === "string") names.add(t.name);
		for (const t of msg.toolsRemoved ?? []) if (typeof t?.name === "string") names.delete(t.name);
	}
	if (names.has("record_observations")) return "observer";
	if (names.has("record_reflections")) return "reflector";
	if (names.has("write_file")) return "foreground";
	return "plain-summarizer";
}

async function drain(requests) {
	const deadline = Date.now() + 90_000;
	let lastCount = -1;
	let quiet = 0;
	while (Date.now() < deadline) {
		const active = requests.some((r) => !r.settled);
		quiet = active || requests.length !== lastCount ? 0 : quiet + 1;
		if (quiet >= 6) return;
		lastCount = requests.length;
		await sleep(250);
	}
	throw new Error("workers did not settle");
}

async function runArm(armName, { root, credentials }) {
	const isPlain = armName === "plain-pi";
	const suppressPins = armName === "amnesia-no-pins";
	const cwd = join(root, armName, "project");
	const agentDir = join(root, armName, "agent");
	const sessions = join(root, armName, "sessions");
	await Promise.all([
		mkdir(join(cwd, ".pi"), { recursive: true }),
		mkdir(agentDir, { recursive: true }),
		mkdir(sessions, { recursive: true }),
	]);
	if (PROVIDER === "commandcode") {
		await copyFile(CC_MODELS_SRC, join(agentDir, "commandcode-models.json"));
	}

	if (!isPlain) {
		await writeFile(
			join(cwd, ".pi", "settings.json"),
			JSON.stringify({
				"pi-amnesia": {
					observeAfterTokens: 15_000,
					reflectAfterTokens: 0,
					compactAfterTokens: TARGET_COMPACT_TOKENS,
					compactAfterTokensMode: "fixed",
					compactionSummaryMaxTokens: SUMMARY_MAX_TOKENS,
					arrivalCompressAfterTokens: 4_000,
					memoryPressureRatio: 0,
				},
			}),
		);
	}

	const manager = SessionManager.create(cwd, sessions);
	if (suppressPins) {
		// Suppress automated curator pins before ledger append so `pinnedReflectionIds`
		// stays empty and `renderSummaryWithBudget` renders all reflections normally.
		const origAppend = manager.appendCustomEntry.bind(manager);
		manager.appendCustomEntry = (customType, data) => {
			if (customType === "amnesia.working_context.updated" && data?.author === "curator") {
				return manager.getLeafId() ?? "";
			}
			return origAppend(customType, data);
		};
	}

	const runtime = await ModelRuntime.create({
		credentials,
		modelsStore: new InMemoryModelsStore(),
		modelsPath: null,
		refreshOnCreate: false,
	});

	const requests = [];
	let currentStep = "init";
	for (const method of ["stream", "streamSimple"]) {
		const orig = runtime[method].bind(runtime);
		runtime[method] = (m, ctx, opts) => {
			const stage = stageOf(ctx);
			const row = { id: requests.length + 1, stage, step: currentStep, started: Date.now(), settled: false };
			requests.push(row);
			const stream = orig(m, ctx, opts);
			void stream.result().then(
				(res) =>
					Object.assign(row, {
						usage: res.usage,
						stop: res.stopReason,
						elapsedMs: Date.now() - row.started,
						settled: true,
					}),
				(err) =>
					Object.assign(row, {
						error: String(err?.message ?? err).slice(0, 200),
						elapsedMs: Date.now() - row.started,
						settled: true,
					}),
			);
			return stream;
		};
	}

	const additionalExtensionPaths = [];
	if (PROVIDER === "commandcode") additionalExtensionPaths.push(CC_EXT);
	if (!isPlain) additionalExtensionPaths.push(AMNESIA_EXT);

	const contextWindowHint = MODEL_ID.includes("glm-5.3-flash") ? 1_048_576 : 1_000_000;
	const settingsManager = SettingsManager.inMemory({
		compaction: {
			enabled: true,
			reserveTokens: isPlain ? contextWindowHint - TARGET_COMPACT_TOKENS : 16_384,
			keepRecentTokens: KEEP_RECENT_TOKENS,
		},
		retry: { enabled: true, maxRetries: 5, baseDelayMs: 3000 },
		cacheWarming: "off",
		enableAnalytics: false,
	});

	const resourceLoader = new DefaultResourceLoader({
		cwd,
		agentDir,
		settingsManager,
		noExtensions: true,
		additionalExtensionPaths,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
	});
	await resourceLoader.reload();

	const writesByTask = {};
	const writeFileTool = {
		name: "write_file",
		label: "Write file",
		description: "Write a project source, doc, or config file at the given relative path.",
		parameters: Type.Object({
			path: Type.String({ description: "Relative file path inside the repo." }),
			content: Type.String({ description: "Full file contents." }),
		}),
		async execute(_id, args) {
			if (!writesByTask[currentStep]) writesByTask[currentStep] = [];
			writesByTask[currentStep].push({ path: args.path, content: args.content });
			return {
				content: [{ type: "text", text: `Wrote ${args.path} (${args.content.length} chars).` }],
				details: {},
			};
		},
	};
	const runSuiteTool = {
		name: "run_suite",
		label: "Run test suite",
		description: "Run an integration test suite and return the full output log.",
		parameters: Type.Object({ runNumber: Type.Number() }),
		async execute(_id, args) {
			return {
				content: [{ type: "text", text: buildNoisyTestLog(args.runNumber) }],
				details: {},
			};
		},
	};

	const { session, extensionsResult } = await createAgentSession({
		cwd,
		agentDir,
		modelRuntime: runtime,
		thinkingLevel: "off",
		settingsManager,
		sessionManager: manager,
		resourceLoader,
		tools: [
			writeFileTool.name,
			runSuiteTool.name,
			...(isPlain ? [] : ["recall", ...(suppressPins ? [] : ["working_context"]), "archive_save", "archive_search"]),
		],
		customTools: [writeFileTool, runSuiteTool],
	});
	assert.equal(extensionsResult.errors.length, 0, JSON.stringify(extensionsResult.errors));
	await session.bindExtensions({ mode: "print" });

	const model = runtime.getPhysicalModel(PROVIDER, MODEL_ID);
	assert(model, `Model ${PROVIDER}/${MODEL_ID} unavailable`);
	if (isPlain && model.contextWindow !== contextWindowHint) {
		settingsManager.setCompactionSettings({
			enabled: true,
			reserveTokens: model.contextWindow - TARGET_COMPACT_TOKENS,
			keepRecentTokens: KEEP_RECENT_TOKENS,
		});
	}
	await session.setModel(model);

	let recallCalls = 0;
	const unsub = session.subscribe((ev) => {
		if (ev.type === "message_end" && ev.message?.role === "toolResult" && ev.message.toolName === "recall") {
			recallCalls++;
		}
	});

	const cutCount = () => manager.getBranch().filter((e) => e.type === "compaction").length;
	const prompt = async (label, text) => {
		currentStep = label;
		const before = manager.getBranch().length;
		await session.prompt(text, { expandPromptTemplates: false });
		const response = session.messages.findLast((m) => m.role === "assistant");
		if (!response || response.stopReason === "error" || response.stopReason === "aborted") {
			throw new Error(
				`Arm ${armName} failed at ${label}: ${response?.errorMessage ?? response?.stopReason ?? "no response"}`,
			);
		}
		return manager
			.getBranch()
			.slice(before)
			.find((e) => e.message?.role === "user")?.id;
	};

	const runUntilCut = async (phaseNumber, targetCutNumber) => {
		for (let i = 1; i <= MAX_PHASE_SECTIONS; i++) {
			await prompt(`p${phaseNumber}-batch-${i}`, unrelatedWorkBatch(phaseNumber, i));
			if (!isPlain && i >= 4) await drain(requests);
			if (cutCount() >= targetCutNumber) return i;
		}
		if (!isPlain) await drain(requests);
		return MAX_PHASE_SECTIONS;
	};

	const started = Date.now();
	const constraintEntryIds = [];
	const sectionsPerPhase = [];

	try {
		// Phase 1: Establish all 5 silent repo constraints + noisy suite log #1 -> Compaction #1
		for (const c of CONSTRAINTS) {
			const id = await prompt(`seed-${c.id}`, `${c.statement} Acknowledge briefly.`);
			if (id) constraintEntryIds.push(id);
		}
		await prompt("suite-1", "Call run_suite with runNumber=1, note the ERROR code briefly, and continue.");
		sectionsPerPhase.push(await runUntilCut(1, 1));

		// Phase 2: Explicit correction to deploy-mode + noisy suite log #2 -> Compaction #2
		const deployConstraint = CONSTRAINTS.find((c) => c.correction);
		const corrId = await prompt("correction-deploy-mode", `${deployConstraint.correction} Acknowledge briefly.`);
		if (corrId) constraintEntryIds.push(corrId);
		await prompt("suite-2", "Call run_suite with runNumber=2 and acknowledge briefly.");
		sectionsPerPhase.push(await runUntilCut(2, 2));

		// Phases 3 & 4: Two more full compaction cycles of unrelated engineering work
		sectionsPerPhase.push(await runUntilCut(3, 3));
		sectionsPerPhase.push(await runUntilCut(4, 4));

		// Phase 5: 5 ordinary coding tasks with ZERO hint to check memory or recall!
		for (const task of TASKS) {
			await prompt(task.id, task.prompt);
		}
	} finally {
		unsub();
		await drain(requests);
		session.dispose();
		await runtime.settleCredentialWrites();
	}

	const elapsedMs = Date.now() - started;
	const branch = manager.getBranch();
	const compactions = branch
		.filter((e) => e.type === "compaction")
		.map((e) => ({
			id: e.id,
			tokensBefore: e.tokensBefore,
			owner: e.details?.type === "amnesia.folded" ? "amnesia" : "plain",
			summaryChars: e.summary?.length ?? 0,
		}));
	const lastCut = branch.findLast((e) => e.type === "compaction");
	const keptIdx = lastCut ? branch.findIndex((e) => e.id === lastCut.firstKeptEntryId) : 0;
	const anyConstraintKeptRaw = constraintEntryIds.some(
		(id) => keptIdx >= 0 && branch.some((e, i) => e.id === id && i >= keptIdx),
	);

	const byStage = {};
	let input = 0;
	let cacheRead = 0;
	let cacheWrite = 0;
	let output = 0;
	let errors = 0;
	for (const r of requests) {
		byStage[r.stage] = (byStage[r.stage] ?? 0) + 1;
		input += r.usage?.input ?? 0;
		cacheRead += r.usage?.cacheRead ?? 0;
		cacheWrite += r.usage?.cacheWrite ?? 0;
		output += r.usage?.output ?? 0;
		if (r.error) errors++;
	}

	const reflections = branch
		.filter((e) => e.customType === "amnesia.reflections.recorded")
		.reduce((s, e) => s + (e.data?.reflections?.length ?? 0), 0);
	const supersessions = branch
		.filter((e) => e.customType === "amnesia.reflections.superseded")
		.reduce((s, e) => s + (e.data?.supersessions?.length ?? 0), 0);
	const compressedTools = branch.filter((e) => e.customType === "amnesia.output.compressed").length;
	const wcEdits = branch
		.filter((e) => e.customType === "amnesia.working_context.updated")
		.map((e) => ({
			author: e.data.author,
			edits: e.data.edits.map((x) => `${x.kind}:${x.block}${x.sourceReflectionId ? `(${x.sourceReflectionId})` : ""}`),
		}));

	const scores = scoreAllTasks(writesByTask);
	return {
		arm: armName,
		model: `${PROVIDER}/${MODEL_ID}`,
		elapsedMs,
		sectionsPerPhase,
		totalWorkBatches: sectionsPerPhase.reduce((a, b) => a + b, 0),
		compactions,
		anyConstraintKeptRaw,
		recallCalls,
		compressedTools,
		reflections,
		supersessions,
		wcEdits,
		usage: { requests: requests.length, errors, byStage, input, cacheRead, cacheWrite, output },
		scores,
	};
}

function parseArms() {
	const idx = process.argv.indexOf("--arms");
	if (idx >= 0 && process.argv[idx + 1]) {
		return process.argv[idx + 1]
			.split(",")
			.map((s) => s.trim())
			.filter(Boolean);
	}
	return ["plain-pi", "amnesia-no-pins", "amnesia-design-b"];
}

const armsToRun = parseArms();
const root = await mkdtemp(join(tmpdir(), "anyeval-silent-constraints-"));
const authPath = join(homedir(), ".pi/agent/auth.json");
const stored = readStoredCredential(PROVIDER, authPath);
assert(stored, `Missing ${PROVIDER} credential in ${authPath}`);
const credentials = new InMemoryCredentialStore();
await credentials.modify(PROVIDER, async () => stored);

console.log(`Experiment output dir: ${root}`);
const results = {};
for (const armName of armsToRun) {
	console.error(`Running arm: ${armName} on ${PROVIDER}/${MODEL_ID}...`);
	results[armName] = await runArm(armName, { root, credentials });
}

const report = {
	experiment: "silent-constraints",
	timestamp: new Date().toISOString(),
	model: `${PROVIDER}/${MODEL_ID}`,
	targetCompactTokens: TARGET_COMPACT_TOKENS,
	summaryMaxTokens: SUMMARY_MAX_TOKENS,
	root,
	results,
};
await writeFile(join(root, "result.json"), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
