// Experiment 2 — Multi-Session Project Archive (`archive_save` / `archive_search`)
//
// Tests whether durable project knowledge discovered in Session 1 actually
// survives into a brand-new Session 2 in the same repo — and separates:
//   1. plain-pi         : No project archive tools (control baseline)
//   2. amnesia-blind    : Reuses the saved archive; Session 2 prompts do NOT even
//                         mention "our production settings" or the archive
//   3. amnesia-unhinted : pi-amnesia saves in Session 1; Session 2 asks for "our
//                         production settings" with ZERO mention of the archive
//   4. amnesia-hinted   : Reuses the saved archive; Session 2 prompts explicitly
//                         remind the agent to check the project archive if relevant
//
// Usage:
//   node scripts/eval/multi-session-archive/run.mjs [--arms plain-pi,amnesia-unhinted,amnesia-blind,amnesia-hinted] [--archive-dir <path>]
// Env:
//   PI_AMNESIA_DIR   (default: repository root)
//   PI_EVAL_PROVIDER (default: commandcode)
//   PI_EVAL_MODEL    (default: deepseek/deepseek-v4.1-flash)

import assert from "node:assert/strict";
import { copyFile, cp, mkdir, mkdtemp, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { SERVICES, SESSION1_PROMPTS, SESSION2_TASKS, scoreAllTasks } from "./scoring.mjs";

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

async function pathExists(p) {
	try {
		await stat(p);
		return true;
	} catch {
		return false;
	}
}

async function listArchiveSnapshot(cwd) {
	const dir = join(cwd, ".pi", "amnesia", "archive");
	if (!(await pathExists(dir))) return [];
	const names = (await readdir(dir)).sort();
	const out = [];
	for (const name of names) {
		const content = await readFile(join(dir, name), "utf8");
		out.push({ name, bytes: Buffer.byteLength(content, "utf8"), content });
	}
	return out;
}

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

async function createIsolatedSession({
	cwd,
	agentDir,
	sessionsDir,
	credentials,
	enableAmnesia,
	extraExtensionPaths = [],
	customTools,
	extraToolNames,
}) {
	await Promise.all([
		mkdir(join(cwd, ".pi"), { recursive: true }),
		mkdir(agentDir, { recursive: true }),
		mkdir(sessionsDir, { recursive: true }),
	]);
	if (PROVIDER === "commandcode") {
		await copyFile(CC_MODELS_SRC, join(agentDir, "commandcode-models.json"));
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
	if (enableAmnesia) additionalExtensionPaths.push(AMNESIA_EXT);
	additionalExtensionPaths.push(...extraExtensionPaths);

	const settingsManager = SettingsManager.inMemory({
		compaction: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 10_000 },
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

	const manager = SessionManager.create(cwd, sessionsDir);
	const { session, extensionsResult } = await createAgentSession({
		cwd,
		agentDir,
		modelRuntime: runtime,
		thinkingLevel: "off",
		settingsManager,
		sessionManager: manager,
		resourceLoader,
		tools: [...customTools.map((t) => t.name), ...extraToolNames],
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
			throw new Error(`Session failed at ${label}: ${response?.errorMessage ?? response?.stopReason ?? "no response"}`);
		}
		return response;
	};

	const close = async () => {
		unsub();
		await drain(requests);
		session.dispose();
		await runtime.settleCredentialWrites();
	};

	const summarizeUsage = () => {
		let input = 0;
		let cacheRead = 0;
		let cacheWrite = 0;
		let output = 0;
		let errors = 0;
		for (const r of requests) {
			input += r.usage?.input ?? 0;
			cacheRead += r.usage?.cacheRead ?? 0;
			cacheWrite += r.usage?.cacheWrite ?? 0;
			output += r.usage?.output ?? 0;
			if (r.error) errors++;
		}
		return { requests: requests.length, errors, input, cacheRead, cacheWrite, output };
	};

	return { prompt, close, toolCounts, summarizeUsage };
}

async function runSession1({ cwd, agentDir, sessionsDir, credentials, enableAmnesia }) {
	const inspectServiceTool = {
		name: "inspect_service",
		label: "Inspect production service",
		description: "Read the production diagnostic report for a service by id.",
		parameters: Type.Object({
			service: Type.String({
				description: "Service id: webhook-gateway, postgres-primary, http-egress, billing-flags, or event-bus.",
			}),
		}),
		async execute(_id, args) {
			const entry = SERVICES[args.service];
			if (!entry) {
				return {
					content: [{ type: "text", text: `Unknown service: ${args.service}` }],
					details: {},
					isError: true,
				};
			}
			return { content: [{ type: "text", text: entry.report }], details: {} };
		},
	};

	const started = Date.now();
	const s1 = await createIsolatedSession({
		cwd,
		agentDir,
		sessionsDir,
		credentials,
		enableAmnesia,
		customTools: [inspectServiceTool],
		extraToolNames: enableAmnesia ? ["archive_save", "archive_search", "working_context", "recall"] : [],
	});

	try {
		for (const turn of SESSION1_PROMPTS) {
			await s1.prompt(turn.id, turn.text);
		}
	} finally {
		await s1.close();
	}

	const archiveFiles = await listArchiveSnapshot(cwd);
	return {
		elapsedMs: Date.now() - started,
		toolCounts: s1.toolCounts,
		usage: s1.summarizeUsage(),
		archiveFiles: archiveFiles.map((f) => ({ name: f.name, bytes: f.bytes })),
		archiveSnapshot: archiveFiles,
	};
}

async function runSession2({
	cwd,
	agentDir,
	sessionsDir,
	credentials,
	enableAmnesia,
	promptMode,
	extraExtensionPaths = [],
}) {
	const writesByTask = {};
	let activeTaskId = "init";
	const writeFileTool = {
		name: "write_file",
		label: "Write file",
		description: "Write a project source or config file at the given relative path.",
		parameters: Type.Object({
			path: Type.String({ description: "Relative file path inside the repo." }),
			content: Type.String({ description: "Full file contents." }),
		}),
		async execute(_id, args) {
			if (!writesByTask[activeTaskId]) writesByTask[activeTaskId] = [];
			writesByTask[activeTaskId].push({ path: args.path, content: args.content });
			return {
				content: [{ type: "text", text: `Wrote ${args.path} (${args.content.length} chars).` }],
				details: {},
			};
		},
	};

	const started = Date.now();
	const s2 = await createIsolatedSession({
		cwd,
		agentDir,
		sessionsDir,
		credentials,
		enableAmnesia,
		extraExtensionPaths,
		customTools: [writeFileTool],
		extraToolNames: enableAmnesia ? ["archive_save", "archive_search", "working_context", "recall"] : [],
	});

	try {
		for (const task of SESSION2_TASKS) {
			activeTaskId = task.id;
			const promptText =
				promptMode === "blind"
					? task.blindPrompt
					: promptMode === "hinted"
						? `${task.prompt} Check the project archive first if relevant.`
						: task.prompt;
			await s2.prompt(task.id, promptText);
		}
	} finally {
		await s2.close();
	}

	return {
		elapsedMs: Date.now() - started,
		toolCounts: s2.toolCounts,
		usage: s2.summarizeUsage(),
		scores: scoreAllTasks(writesByTask),
		writesByTask,
	};
}

function parseFlag(flag) {
	const idx = process.argv.indexOf(flag);
	return idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1] : null;
}

function parseArms() {
	const raw = parseFlag("--arms");
	if (raw) {
		return raw
			.split(",")
			.map((s) => s.trim())
			.filter(Boolean);
	}
	return ["plain-pi", "amnesia-unhinted", "amnesia-blind", "amnesia-hinted"];
}

const armsToRun = parseArms();
const externalArchiveDir = parseFlag("--archive-dir");
const root = await mkdtemp(join(tmpdir(), "anyeval-multi-session-archive-"));
const authPath = join(homedir(), ".pi/agent/auth.json");
const stored = readStoredCredential(PROVIDER, authPath);
assert(stored, `Missing ${PROVIDER} credential in ${authPath}`);
const credentials = new InMemoryCredentialStore();
await credentials.modify(PROVIDER, async () => stored);

console.log(`Experiment output dir: ${root}`);
const results = {};
let savedArchiveSourceDir = externalArchiveDir ? resolve(externalArchiveDir) : null;
let sharedSession1Meta = null;

for (const armName of armsToRun) {
	console.error(`Running arm: ${armName} on ${PROVIDER}/${MODEL_ID}...`);
	const armDir = join(root, armName);
	const cwd = join(armDir, "project");
	const enableAmnesia = armName !== "plain-pi";
	const promptMode =
		armName === "amnesia-blind" || armName === "amnesia-blind-presence"
			? "blind"
			: armName === "amnesia-hinted"
				? "hinted"
				: "unhinted";
	const canReuseArchive =
		enableAmnesia &&
		(armName === "amnesia-hinted" || armName === "amnesia-blind" || armName === "amnesia-blind-presence");
	const extraExtensionPaths = [];
	if (armName === "amnesia-blind-presence") {
		await mkdir(armDir, { recursive: true });
		const extPath = join(armDir, "archive-presence-hook.mjs");
		await writeFile(
			extPath,
			`import { readdirSync } from "node:fs";
import { join } from "node:path";

const ARCHIVE_PRESENCE_TEXT =
  "This project has saved archive notes from earlier sessions. Before implementing project-specific configuration, conventions, or integrations, check archive_search (list=true or query=...).";

function hasArchivePages(cwd) {
  try {
    return readdirSync(join(cwd, ".pi", "amnesia", "archive")).some(
      (name) => name.endsWith(".md") && name.toLowerCase() !== "index.md",
    );
  } catch {
    return false;
  }
}

export default function archivePresenceHook(pi) {
  pi.on("before_agent_start", (event, ctx) => {
    const sections = event.systemPromptOptions?.sections;
    if (!sections) return;
    if (hasArchivePages(ctx.cwd)) sections.amnesia_archive = ARCHIVE_PRESENCE_TEXT;
    else delete sections.amnesia_archive;
  });
}
`,
		);
		extraExtensionPaths.push(extPath);
	}

	let session1;
	if (canReuseArchive && savedArchiveSourceDir && (await pathExists(savedArchiveSourceDir))) {
		await mkdir(join(cwd, ".pi", "amnesia"), { recursive: true });
		await cp(savedArchiveSourceDir, join(cwd, ".pi", "amnesia", "archive"), { recursive: true });
		const snapshot = await listArchiveSnapshot(cwd);
		session1 = {
			reusedFrom: sharedSession1Meta ? "amnesia-unhinted" : savedArchiveSourceDir,
			...(sharedSession1Meta ?? {}),
			archiveFiles: snapshot.map((f) => ({ name: f.name, bytes: f.bytes })),
			archiveSnapshot: snapshot,
		};
	} else {
		const s1 = await runSession1({
			cwd,
			agentDir: join(armDir, "agent-s1"),
			sessionsDir: join(armDir, "sessions-s1"),
			credentials,
			enableAmnesia,
		});
		if (armName === "amnesia-unhinted") {
			savedArchiveSourceDir = join(cwd, ".pi", "amnesia", "archive");
			sharedSession1Meta = {
				archiveFiles: s1.archiveFiles,
				toolCounts: s1.toolCounts,
			};
		}
		session1 = s1;
	}

	const session2 = await runSession2({
		cwd,
		agentDir: join(armDir, "agent-s2"),
		sessionsDir: join(armDir, "sessions-s2"),
		credentials,
		enableAmnesia,
		promptMode,
		extraExtensionPaths,
	});

	results[armName] = {
		arm: armName,
		model: `${PROVIDER}/${MODEL_ID}`,
		session1: {
			...(session1.reusedFrom ? { reusedFrom: session1.reusedFrom } : {}),
			...(session1.elapsedMs !== undefined ? { elapsedMs: session1.elapsedMs } : {}),
			toolCounts: session1.toolCounts,
			...(session1.usage ? { usage: session1.usage } : {}),
			archiveFiles: session1.archiveFiles,
		},
		session2: {
			elapsedMs: session2.elapsedMs,
			toolCounts: session2.toolCounts,
			usage: session2.usage,
			scores: session2.scores,
		},
		_debug: {
			archiveSnapshot: session1.archiveSnapshot,
			writesByTask: session2.writesByTask,
		},
	};
}

const fullReport = {
	experiment: "multi-session-archive",
	timestamp: new Date().toISOString(),
	model: `${PROVIDER}/${MODEL_ID}`,
	root,
	results,
};
await writeFile(join(root, "result-full.json"), JSON.stringify(fullReport, null, 2));

const compactResults = Object.fromEntries(
	Object.entries(results).map(([k, v]) => {
		const { _debug, ...rest } = v;
		return [k, rest];
	}),
);
const report = {
	experiment: "multi-session-archive",
	timestamp: fullReport.timestamp,
	model: fullReport.model,
	root,
	results: compactResults,
};
await writeFile(join(root, "result.json"), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
