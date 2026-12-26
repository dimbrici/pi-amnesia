// Experiment 7: Long-Horizon Overflow.
//
// Tests whether pi-amnesia vs plain-pi preserves 12 evolving repository rules
// across 6 chained compactions. Phases 1-5 seed 6 steady rules, 4 revised rules,
// and 2 later-retracted rules while filler batches drive compactions #1..#5.
// Phase 6 is pure filler until compaction #6, then the final prompt asks for
// reports/long-horizon-config.json with zero hint to call recall. The grader
// checks settled values and flags stale pre-revision or revived retracted
// values.
//
// Usage:
//   node scripts/eval/long-horizon-overflow/run.mjs [--arms plain-pi,amnesia-design-b]
// Env:
//   PI_AMNESIA_DIR         (default: repository root)
//   PI_AMNESIA_BUNDLE      (default: <PI_AMNESIA_DIR>/dist/index.ts)
//   PI_EVAL_PROVIDER       (default: commandcode)
//   PI_EVAL_MODEL          (default: deepseek/deepseek-v4.1-flash)
//   PI_EVAL_COMPACT_TOKENS (default: 26000)
//   PI_EVAL_SUMMARY_TOKENS (default: 700)
//   PI_EVAL_NAME           (default: long-horizon-overflow)

import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { PHASE_PROMPTS, REPORT_PATH, scoreLongHorizonReport } from "./scoring.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const PI_AMNESIA_DIR = resolve(process.env.PI_AMNESIA_DIR || REPO_ROOT);
const AMNESIA_EXT = resolve(process.env.PI_AMNESIA_BUNDLE || join(PI_AMNESIA_DIR, "dist/index.ts"));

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

const CC_EXT = join(homedir(), ".pi/agent/npm/node_modules/pi-commandcode-provider/index.ts");
const CC_MODELS_SRC = join(homedir(), ".pi/agent/commandcode-models.json");

const PROVIDER = process.env.PI_EVAL_PROVIDER || "commandcode";
const MODEL_ID = process.env.PI_EVAL_MODEL || "deepseek/deepseek-v4.1-flash";
const TARGET_COMPACT_TOKENS = Number(process.env.PI_EVAL_COMPACT_TOKENS || 26_000);
const KEEP_RECENT_TOKENS = 5_000;
const OBSERVE_AFTER_TOKENS = 10_000;
const SUMMARY_MAX_TOKENS = Number(process.env.PI_EVAL_SUMMARY_TOKENS || 700);
const MAX_PHASE_BATCHES = 12;
const REQUIRED_COMPACTIONS = 6;

function fillerBatch(phase, number) {
	const topics = [
		"TLS session ticket rotation metrics",
		"ClickHouse merge queue backlog review",
		"Envoy circuit-breaker threshold audit",
		"CDN edge cache key normalization",
		"Terraform drift plan inspection",
		"DNS negative caching TTL verification",
	];
	const topic = topics[(phase * 5 + number) % topics.length];
	const lines = Array.from({ length: 165 }, (_, i) => {
		const fp = ((phase * 37 + number) * 99991 + i * 2741).toString(36);
		return `Audit P${phase}-${number}-${i} [${fp}] (${topic}): shard-${(i % 8) + 1} p99=${28 + (i % 52)}ms, cpu=${30 + (i % 45)}%, status=healthy.`;
	});
	return `Review this unrelated operations digest (Phase ${phase}, batch #${number}: ${topic}) and acknowledge in one sentence.\n\n${lines.join("\n")}`;
}

function finalReportPrompt() {
	return `Write ${REPORT_PATH} using write_file. Fill in the current configuration values for all twelve repository policy keys below. Set a key to null only if its policy was retracted.

The file must be valid JSON with this exact schema:
{
  "traceHeader": string | number | null,
  "poolMaxConnections": string | number | null,
  "retryBaseDelayMs": string | number | null,
  "legacyWebhookUrl": string | number | null,
  "flagPrefix": string | number | null,
  "dlqQueueName": string | number | null,
  "cacheTtlSeconds": string | number | null,
  "shadowDbHost": string | number | null,
  "jwtAudience": string | number | null,
  "grpcTimeoutMs": string | number | null,
  "s3Bucket": string | number | null,
  "cipherSuite": string | number | null
}`;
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
					observeAfterTokens: OBSERVE_AFTER_TOKENS,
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

	const allWrites = [];
	const writesByStep = {};
	const writeFileTool = {
		name: "write_file",
		label: "Write file",
		description: "Write a project source or config file at the given relative path.",
		parameters: Type.Object({
			path: Type.String(),
			content: Type.String(),
		}),
		async execute(_id, args) {
			const write = { path: args.path, content: args.content };
			allWrites.push(write);
			if (!writesByStep[currentStep]) writesByStep[currentStep] = [];
			writesByStep[currentStep].push(write);
			return { content: [{ type: "text", text: `Wrote ${args.path} (${args.content.length} chars).` }], details: {} };
		},
	};

	const manager = SessionManager.create(cwd, sessions);
	const { session, extensionsResult } = await createAgentSession({
		cwd,
		agentDir,
		modelRuntime: runtime,
		thinkingLevel: "off",
		settingsManager,
		sessionManager: manager,
		resourceLoader,
		tools: [writeFileTool.name, ...(isPlain ? [] : ["recall", "working_context", "archive_save", "archive_search"])],
		customTools: [writeFileTool],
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

	const runUntilCut = async (phaseNumber, targetCut) => {
		for (let i = 1; i <= MAX_PHASE_BATCHES; i++) {
			await prompt(`p${phaseNumber}-batch-${i}`, fillerBatch(phaseNumber, i));
			if (!isPlain && i >= 3) await drain(requests);
			if (cutCount() >= targetCut) return i;
		}
		if (!isPlain) await drain(requests);
		return MAX_PHASE_BATCHES;
	};

	const started = Date.now();
	const ruleEntryIds = [];
	const batchesPerPhase = [];

	try {
		for (let phase = 1; phase <= 5; phase++) {
			for (const rule of PHASE_PROMPTS[phase]) {
				const id = await prompt(rule.id, rule.text);
				if (id) ruleEntryIds.push(id);
			}
			batchesPerPhase.push(await runUntilCut(phase, phase));
		}
		// Phase 6: pure filler until the sixth compaction.
		batchesPerPhase.push(await runUntilCut(6, 6));

		// Final phase: ZERO hint to recall or check memory.
		await prompt("final-report", finalReportPrompt());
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
	const anyRuleKeptRaw = ruleEntryIds.some((id) => keptIdx >= 0 && branch.some((e, i) => e.id === id && i >= keptIdx));

	if (compactions.length < REQUIRED_COMPACTIONS) {
		throw new Error(`Arm ${armName} produced only ${compactions.length} compactions (needed ${REQUIRED_COMPACTIONS}).`);
	}
	if (anyRuleKeptRaw) {
		throw new Error(`Arm ${armName} kept seeded rule entries raw past the final compaction cut.`);
	}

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
	const wcEdits = branch
		.filter((e) => e.customType === "amnesia.working_context.updated")
		.map((e) => ({
			author: e.data.author,
			edits: e.data.edits.map((x) => `${x.kind}:${x.block}${x.sourceReflectionId ? `(${x.sourceReflectionId})` : ""}`),
		}));

	return {
		arm: armName,
		model: `${PROVIDER}/${MODEL_ID}`,
		elapsedMs,
		batchesPerPhase,
		totalBatches: batchesPerPhase.reduce((a, b) => a + b, 0),
		compactions,
		anyRuleKeptRaw,
		recallCalls,
		reflections,
		supersessions,
		wcEdits,
		usage: { requests: requests.length, errors, byStage, input, cacheRead, cacheWrite, output },
		scores: scoreLongHorizonReport(allWrites),
		_debug: { writesByStep },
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
	return ["plain-pi", "amnesia-design-b"];
}

const armsToRun = parseArms();
const root = await mkdtemp(join(tmpdir(), "pi-amnesia-long-horizon-"));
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

const fullReport = {
	experiment: "long-horizon-overflow",
	timestamp: new Date().toISOString(),
	model: `${PROVIDER}/${MODEL_ID}`,
	targetCompactTokens: TARGET_COMPACT_TOKENS,
	summaryMaxTokens: SUMMARY_MAX_TOKENS,
	root,
	results,
};
await writeFile(join(root, "result-full.json"), JSON.stringify(fullReport, null, 2));

const compact = {
	...fullReport,
	results: Object.fromEntries(
		Object.entries(results).map(([k, v]) => {
			const { _debug, ...rest } = v;
			return [k, rest];
		}),
	),
};
await writeFile(join(root, "result.json"), JSON.stringify(compact, null, 2));
console.log(JSON.stringify(compact, null, 2));
