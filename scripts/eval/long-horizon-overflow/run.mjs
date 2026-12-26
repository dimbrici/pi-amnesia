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
//   node scripts/eval/long-horizon-overflow/run.mjs [--arms plain-pi,amnesia-design-b,amnesia-tuned]
// Env:
//   PI_AMNESIA_DIR               (default: repository root)
//   PI_AMNESIA_BUNDLE            (default: <PI_AMNESIA_DIR>/dist/index.ts)
//   PI_EVAL_PROVIDER             (default: commandcode)
//   PI_EVAL_MODEL                (default: deepseek/deepseek-v4.1-flash)
//   PI_EVAL_WORKER_MODEL         (optional memory-worker model id)
//   PI_EVAL_WORKER_PROVIDER      (default: PI_EVAL_PROVIDER)
//   PI_EVAL_OBSERVE_TOKENS       (optional observeAfterTokens override)
//   PI_EVAL_WORKER_MEMORY_TOKENS (optional workerMemoryMaxTokens override)
//   PI_EVAL_COMPACT_TOKENS       (default: 26000)
//   PI_EVAL_SUMMARY_TOKENS       (default: 700)
//   PI_EVAL_NAME                 (default: long-horizon-overflow)

import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	assertCompactionCutValidity,
	buildAmnesiaWorkerConfig,
	disposeSessionSafely,
	drain,
	instrumentRuntime,
	loadPiSdk,
	prepareProviderAgentDir,
	resolveEvalPaths,
	summarizeRequestUsage,
	writeEvalReports,
} from "../_harness.mjs";
import { PHASE_PROMPTS, REPORT_PATH, scoreLongHorizonReport } from "./scoring.mjs";

const PATHS = resolveEvalPaths();
const AMNESIA_EXT = PATHS.amnesiaBundle;
const {
	createAgentSession,
	DefaultResourceLoader,
	ModelRuntime,
	readStoredCredential,
	SessionManager,
	SettingsManager,
	InMemoryCredentialStore,
	InMemoryModelsStore,
	Type,
} = await loadPiSdk();

const PROVIDER = process.env.PI_EVAL_PROVIDER || "commandcode";
const WORKER_PROVIDER = (process.env.PI_EVAL_WORKER_PROVIDER || "").trim() || PROVIDER;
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
	const providers = isPlain ? [PROVIDER] : [...new Set([PROVIDER, WORKER_PROVIDER])];
	const providerExts = [
		...new Set((await Promise.all(providers.map((p) => prepareProviderAgentDir(p, agentDir, PATHS)))).flat()),
	];

	if (!isPlain) {
		await writeFile(
			join(cwd, ".pi", "settings.json"),
			JSON.stringify({
				"pi-amnesia": buildAmnesiaWorkerConfig({
					armName,
					provider: PROVIDER,
					defaultObserveAfterTokens: OBSERVE_AFTER_TOKENS,
					compactAfterTokens: TARGET_COMPACT_TOKENS,
					summaryMaxTokens: SUMMARY_MAX_TOKENS,
				}),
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
	instrumentRuntime(runtime, requests, () => currentStep);

	const additionalExtensionPaths = [...providerExts];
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
		await disposeSessionSafely({ unsub, requests, session, runtime });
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

	assertCompactionCutValidity({
		armName,
		isPlain,
		compactions,
		minCompactions: REQUIRED_COMPACTIONS,
		anyRuleKeptRaw,
		rawLabel: "seeded rule entries",
	});

	const usage = summarizeRequestUsage(requests);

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
		usage,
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
const credentials = new InMemoryCredentialStore();
const requiredProviders = armsToRun.every((a) => a === "plain-pi")
	? [PROVIDER]
	: [...new Set([PROVIDER, WORKER_PROVIDER])];
for (const prov of requiredProviders) {
	const stored = readStoredCredential(prov, PATHS.authPath);
	assert(stored, `Missing ${prov} credential in ${PATHS.authPath}`);
	await credentials.modify(prov, async () => stored);
}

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
const compact = await writeEvalReports(root, fullReport);
console.log(JSON.stringify(compact, null, 2));
