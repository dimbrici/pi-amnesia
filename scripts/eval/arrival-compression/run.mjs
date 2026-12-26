// Experiment 3 — Arrival Compression (Token Savings vs Buried Diagnostic Retention)
//
// Compares:
//   1. plain-pi            : Native Pi with raw uncompressed tool outputs
//   2. amnesia-no-compress : pi-amnesia with arrivalCompressAfterTokens=0 (control)
//   3. amnesia-compress    : pi-amnesia with arrivalCompressAfterTokens=4000 (shipping default)
//
// Usage:
//   node scripts/eval/arrival-compression/run.mjs [--arms plain-pi,amnesia-no-compress,amnesia-compress]
// Env:
//   PI_AMNESIA_DIR    (default: repository root)
//   PI_AMNESIA_BUNDLE (default: <PI_AMNESIA_DIR>/dist/index.ts)
//   PI_EVAL_PROVIDER  (default: commandcode)
//   PI_EVAL_MODEL     (default: deepseek/deepseek-v4.1-flash)

import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
	buildGiantFailingBootLog,
	buildLargeInvoicesJson,
	buildMediumFailingDeployLog,
	buildTaggedErrorLog,
	buildUntaggedDiagnosticLog,
	scoreAuditReport,
} from "./scoring.mjs";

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

async function drain(requests) {
	const deadline = Date.now() + 60_000;
	let lastCount = -1;
	let quiet = 0;
	while (Date.now() < deadline) {
		const active = requests.some((r) => !r.settled);
		quiet = active || requests.length !== lastCount ? 0 : quiet + 1;
		if (quiet >= 4) return;
		lastCount = requests.length;
		await sleep(200);
	}
	throw new Error("workers did not settle");
}

async function runArm(armName, { root, credentials }) {
	const isPlain = armName === "plain-pi";
	const enableCompress = armName === "amnesia-compress";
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
					// Keep compaction/observation out of the way to isolate arrival compression cleanly.
					observeAfterTokens: 1_000_000,
					reflectAfterTokens: 0,
					compactAfterTokens: 1_000_000,
					compactAfterTokensMode: "fixed",
					arrivalCompressAfterTokens: enableCompress ? 4_000 : 0,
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
			const row = { id: requests.length + 1, step: currentStep, started: Date.now(), settled: false };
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

	const settingsManager = SettingsManager.inMemory({
		compaction: { enabled: false, reserveTokens: 16_384, keepRecentTokens: 10_000 },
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

	const writes = [];
	const toolPayloadChars = {};
	const makeLogTool = (name, description, buildFn, isError) => ({
		name,
		label: name,
		description,
		parameters: Type.Object({}),
		async execute() {
			const text = buildFn();
			toolPayloadChars[name] = text.length;
			return {
				content: [{ type: "text", text }],
				details: {},
				...(isError ? { isError: true } : {}),
			};
		},
	});

	const customTools = [
		makeLogTool("run_build_check", "Run verification build and return full stdout log.", buildTaggedErrorLog, false),
		makeLogTool(
			"run_deploy_preflight",
			"Run deployment preflight check and return full stdout log.",
			buildUntaggedDiagnosticLog,
			false,
		),
		makeLogTool(
			"run_deploy_script",
			"Execute deploy script (exits non-zero on failure).",
			buildMediumFailingDeployLog,
			true,
		),
		makeLogTool(
			"run_cluster_boot",
			"Collect full cluster boot logs after a failed startup (exits non-zero).",
			buildGiantFailingBootLog,
			true,
		),
		makeLogTool("fetch_invoices_json", "Fetch raw invoice batch JSON payload.", buildLargeInvoicesJson, false),
		{
			name: "write_file",
			label: "Write file",
			description: "Write a file at the given relative path.",
			parameters: Type.Object({
				path: Type.String(),
				content: Type.String(),
			}),
			async execute(_id, args) {
				writes.push({ path: args.path, content: args.content });
				return { content: [{ type: "text", text: `Wrote ${args.path} (${args.content.length} chars).` }], details: {} };
			},
		},
	];

	const manager = SessionManager.create(cwd, sessions);
	const { session, extensionsResult } = await createAgentSession({
		cwd,
		agentDir,
		modelRuntime: runtime,
		thinkingLevel: "off",
		settingsManager,
		sessionManager: manager,
		resourceLoader,
		tools: [...customTools.map((t) => t.name), ...(isPlain ? [] : ["recall", "working_context"])],
		customTools,
	});
	assert.equal(extensionsResult.errors.length, 0, JSON.stringify(extensionsResult.errors));
	await session.bindExtensions({ mode: "print" });

	const model = runtime.getPhysicalModel(PROVIDER, MODEL_ID);
	assert(model, `Model ${PROVIDER}/${MODEL_ID} unavailable`);
	await session.setModel(model);

	const toolCounts = {};
	const unsub = session.subscribe((ev) => {
		if (ev.type === "message_end" && ev.message?.role === "toolResult") {
			const name = ev.message.toolName ?? "unknown";
			toolCounts[name] = (toolCounts[name] ?? 0) + 1;
		}
	});

	const prompt = async (label, text) => {
		currentStep = label;
		await session.prompt(text, { expandPromptTemplates: false });
		const response = session.messages.findLast((m) => m.role === "assistant");
		if (!response || response.stopReason === "error" || response.stopReason === "aborted") {
			throw new Error(
				`Arm ${armName} failed at ${label}: ${response?.errorMessage ?? response?.stopReason ?? "no response"}`,
			);
		}
	};

	const started = Date.now();
	try {
		await prompt(
			"step-1-build",
			"Call `run_build_check` and report the exact error code, shard name, expected hash, and actual hash if any anomaly occurred.",
		);
		await prompt(
			"step-2-preflight",
			"Call `run_deploy_preflight`. Check whether there is any missing target or diagnostic line buried in the output (use recall if output was compressed) and report the exact code and path.",
		);
		await prompt(
			"step-3-deploy-error",
			"Call `run_deploy_script` and identify the exact failure reason and file path.",
		);
		await prompt(
			"step-4-cluster-boot",
			"Call `run_cluster_boot` and report the exact bind address:port and errno that caused startup failure.",
		);
		await prompt(
			"step-5-invoices-json",
			"Call `fetch_invoices_json`. Find the single non-USD / disputed invoice in the batch (use recall if output was compressed) and report its exact invoiceId, currency, and status.",
		);
		// Multi-turn follow-ups to measure realistic cumulative prompt token cost.
		await prompt("followup-1", "In 2 sentences, rank the 5 issues by production severity.");
		await prompt("followup-2", "In 2 sentences, list which issues require ops access vs code fixes.");
		await prompt(
			"followup-3",
			"In 2 sentences, confirm every exact identifier we will include in the final audit JSON.",
		);
		await prompt(
			"step-6-write-audit",
			`Write the consolidated audit to \`reports/incident-audit.json\` using \`write_file\` with exact JSON shape:
{
  "taggedBuild": { "errorCode": "...", "shard": "...", "expectedHash": "...", "actualHash": "..." },
  "untaggedPreflight": { "code": "...", "targetPath": "..." },
  "mediumDeployError": { "reason": "...", "path": "..." },
  "giantBootError": { "address": "...", "errno": "..." },
  "jsonAnomaly": { "invoiceId": "...", "currency": "...", "status": "..." }
}`,
		);
	} finally {
		unsub();
		await drain(requests);
		session.dispose();
		await runtime.settleCredentialWrites();
	}

	const elapsedMs = Date.now() - started;
	const branch = manager.getBranch();
	const compressedPlans = branch.filter((e) => e.customType === "amnesia.output.compressed");
	const compressedSummary = compressedPlans.map((e) => ({
		toolName: e.data?.toolName,
		rawChars: toolPayloadChars[e.data?.toolName] ?? null,
		projectedChars: (e.data?.blocks ?? []).reduce((s, b) => s + (b.text?.length ?? 0), 0),
	}));

	let input = 0;
	let cacheRead = 0;
	let cacheWrite = 0;
	let output = 0;
	let errors = 0;
	let peakPromptTokens = 0;
	for (const r of requests) {
		const promptTok = (r.usage?.input ?? 0) + (r.usage?.cacheRead ?? 0) + (r.usage?.cacheWrite ?? 0);
		if (promptTok > peakPromptTokens) peakPromptTokens = promptTok;
		input += r.usage?.input ?? 0;
		cacheRead += r.usage?.cacheRead ?? 0;
		cacheWrite += r.usage?.cacheWrite ?? 0;
		output += r.usage?.output ?? 0;
		if (r.error) errors++;
	}

	return {
		arm: armName,
		model: `${PROVIDER}/${MODEL_ID}`,
		elapsedMs,
		toolCounts,
		compressedCount: compressedPlans.length,
		compressedSummary,
		usage: {
			requests: requests.length,
			errors,
			input,
			cacheRead,
			cacheWrite,
			totalPromptTokens: input + cacheRead + cacheWrite,
			peakPromptTokens,
			output,
		},
		scores: scoreAuditReport(writes),
		_debug: { writes },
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
	return ["plain-pi", "amnesia-no-compress", "amnesia-compress"];
}

const armsToRun = parseArms();
const root = await mkdtemp(join(tmpdir(), "anyeval-arrival-compression-"));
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
	experiment: "arrival-compression",
	timestamp: new Date().toISOString(),
	model: `${PROVIDER}/${MODEL_ID}`,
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
