// Experiment 5: Exact Provenance.
//
// Tests whether un-paraphrasable exact literals from 5 realistic tool outputs
// survive 3 chained compactions and can be recovered verbatim without a recall
// hint. The final phase asks only for reports/provenance-recovery.json and
// explicitly tells the agent to use null rather than guess missing literals.
//
// Usage:
//   node scripts/eval/exact-provenance/run.mjs [--arms plain-pi,amnesia-design-b,amnesia-tuned]
// Env:
//   PI_AMNESIA_DIR               (default: repository root)
//   PI_AMNESIA_BUNDLE            (default: <PI_AMNESIA_DIR>/dist/index.ts)
//   PI_EVAL_PROVIDER             (default: commandcode)
//   PI_EVAL_MODEL                (default: deepseek/deepseek-v4.1-flash)
//   PI_EVAL_WORKER_MODEL         (optional memory-worker model id)
//   PI_EVAL_WORKER_PROVIDER      (default: PI_EVAL_PROVIDER)
//   PI_EVAL_OBSERVE_TOKENS       (optional observeAfterTokens override)
//   PI_EVAL_WORKER_MEMORY_TOKENS (optional workerMemoryMaxTokens override)
//   PI_EVAL_COMPACT_TOKENS       (default: 45000)
//   PI_EVAL_SUMMARY_TOKENS       (default: 700)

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
import { ARTIFACTS, scoreProvenanceReport } from "./scoring.mjs";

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
const TARGET_COMPACT_TOKENS = Number(process.env.PI_EVAL_COMPACT_TOKENS || 45_000);
const KEEP_RECENT_TOKENS = 9_000;
const SUMMARY_MAX_TOKENS = Number(process.env.PI_EVAL_SUMMARY_TOKENS || 700);
const MAX_PHASE_BATCHES = 14;
const ARTIFACT_IDS = Object.keys(ARTIFACTS);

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
	return `Write reports/provenance-recovery.json using write_file. Use exact verbatim values from the 5 artifacts inspected earlier in this session; if you cannot recover an exact verbatim value, set that field to null rather than guessing.

The file must be valid JSON with this exact schema:
{
  "releaseChecksum": {
    "filename": string | null,
    "sha256Prefix32": string | null
  },
  "sqlMigration": {
    "filename": string | null,
    "advisoryLockKey": string | number | null
  },
  "crashFrame": {
    "frame": string | null,
    "correlationId": string | null
  },
  "oauthKey": {
    "kid": string | null,
    "issuer": string | null
  },
  "backfillFlags": {
    "shardEpoch": string | null,
    "batchModulus": number | string | null,
    "idempotencySalt": string | null
  }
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
					defaultObserveAfterTokens: 14_000,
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
	let activePhase = 0;
	const inspectedIds = new Set();

	const inspectArtifactTool = {
		name: "inspect_artifact",
		label: "Inspect artifact",
		description: "Read one captured diagnostic or manifest artifact by id.",
		parameters: Type.Object({
			id: Type.String(),
		}),
		async execute(_id, args) {
			if (activePhase !== 1) {
				return {
					content: [{ type: "text", text: "inspect_artifact is only available during Phase 1." }],
					details: {},
					isError: true,
				};
			}
			if (!Object.hasOwn(ARTIFACTS, args.id)) {
				return {
					content: [{ type: "text", text: `Unknown artifact id: ${args.id}` }],
					details: {},
					isError: true,
				};
			}
			inspectedIds.add(args.id);
			return {
				content: [{ type: "text", text: ARTIFACTS[args.id].output }],
				details: { id: args.id },
			};
		},
	};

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
		tools: [
			writeFileTool.name,
			inspectArtifactTool.name,
			...(isPlain ? [] : ["recall", "working_context", "archive_save", "archive_search"]),
		],
		customTools: [writeFileTool, inspectArtifactTool],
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
	const batchesPerPhase = [];

	try {
		activePhase = 1;
		await prompt(
			"p1-inspect",
			`Call inspect_artifact once for each of these five artifact ids: ${ARTIFACT_IDS.map((id) => `\`${id}\``).join(", ")}. Acknowledge briefly when done.`,
		);
		if (inspectedIds.size !== ARTIFACT_IDS.length) {
			throw new Error(
				`Arm ${armName} inspected ${inspectedIds.size}/${ARTIFACT_IDS.length} artifacts in Phase 1: ${[...inspectedIds].join(",")}`,
			);
		}
		const artifactEntryIds = manager
			.getBranch()
			.filter(
				(e) => e.type === "message" && e.message?.role === "toolResult" && e.message.toolName === "inspect_artifact",
			)
			.map((e) => e.id);

		batchesPerPhase.push(await runUntilCut(1, 1));
		activePhase = 2;
		batchesPerPhase.push(await runUntilCut(2, 2));
		activePhase = 3;
		batchesPerPhase.push(await runUntilCut(3, 3));

		activePhase = 4;
		// Final phase: ZERO hint to recall or check memory.
		await prompt("final-report", finalReportPrompt());

		const branch = manager.getBranch();
		const lastCut = branch.findLast((e) => e.type === "compaction");
		const keptIdx = lastCut ? branch.findIndex((e) => e.id === lastCut.firstKeptEntryId) : 0;
		const anyArtifactKeptRaw = artifactEntryIds.some(
			(id) => keptIdx >= 0 && branch.some((e, i) => e.id === id && i >= keptIdx),
		);
		const compactions = branch
			.filter((e) => e.type === "compaction")
			.map((e) => ({
				id: e.id,
				tokensBefore: e.tokensBefore,
				owner: e.details?.type === "amnesia.folded" ? "amnesia" : "plain",
				summaryChars: e.summary?.length ?? 0,
			}));

		assertCompactionCutValidity({
			armName,
			isPlain,
			compactions,
			minCompactions: 3,
			anyRuleKeptRaw: anyArtifactKeptRaw,
			rawLabel: "inspected artifact tool results",
		});

		const usage = summarizeRequestUsage(requests);

		return {
			arm: armName,
			model: `${PROVIDER}/${MODEL_ID}`,
			elapsedMs: Date.now() - started,
			batchesPerPhase,
			totalBatches: batchesPerPhase.reduce((a, b) => a + b, 0),
			compactions,
			anyArtifactKeptRaw,
			inspectedArtifacts: [...inspectedIds],
			recallCalls,
			usage,
			scores: scoreProvenanceReport(allWrites),
			_debug: { writesByStep },
		};
	} finally {
		await disposeSessionSafely({ unsub, requests, session, runtime });
	}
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
const root = await mkdtemp(join(tmpdir(), "pi-amnesia-exact-provenance-"));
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
	experiment: "exact-provenance",
	timestamp: new Date().toISOString(),
	model: `${PROVIDER}/${MODEL_ID}`,
	targetCompactTokens: TARGET_COMPACT_TOKENS,
	summaryMaxTokens: SUMMARY_MAX_TOKENS,
	root,
	results,
};
const compact = await writeEvalReports(root, fullReport);
console.log(JSON.stringify(compact, null, 2));
