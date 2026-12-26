import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
	type AssistantMessage,
	createAssistantMessageEventStream,
	InMemoryCredentialStore,
	InMemoryModelsStore,
} from "@earendil-works/pi-ai";
import {
	createAgentSession,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Entry } from "../src/session-ledger/types.js";
import { AMNESIA_WORKING_CONTEXT_UPDATED, foldWorkingContext, lineIdForContent } from "../src/working-context/index.js";

const EXTENSION_PATH = resolve(process.cwd(), "dist/index.ts");
const SRC_DIR = resolve(process.cwd(), "src");
const STALE_TOLERANCE_MS = 2_000;

function newestSrcFile(dir: string): { path: string; mtimeMs: number } | undefined {
	let newest: { path: string; mtimeMs: number } | undefined;
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const fullPath = join(dir, entry.name);
		const candidate = entry.isDirectory()
			? newestSrcFile(fullPath)
			: entry.name.endsWith(".ts")
				? { path: fullPath, mtimeMs: statSync(fullPath).mtimeMs }
				: undefined;
		if (candidate && (!newest || candidate.mtimeMs > newest.mtimeMs)) newest = candidate;
	}
	return newest;
}

function assertFreshDistBundle(): void {
	if (!existsSync(EXTENSION_PATH)) {
		throw new Error("dist/index.ts is missing — run `npm run build` or `npm run verify` first.");
	}
	const distMtime = statSync(EXTENSION_PATH).mtimeMs;
	const newest = newestSrcFile(SRC_DIR);
	if (newest && newest.mtimeMs > distMtime + STALE_TOLERANCE_MS) {
		throw new Error(
			`dist/index.ts is stale (older than ${newest.path.replace(`${process.cwd()}/`, "")}) — run \`npm run build\` or \`npm run verify\` first.`,
		);
	}
}
const PROVIDER_ID = "mock-amnesia";
const MODEL_ID = "mock-chat";

type RequestKind = "foreground" | "observer" | "reflector" | "curator";

type CapturedRequest = {
	index: number;
	kind: RequestKind;
	toolNames: string[];
	systemPrompt: string;
	messages: any[];
	aborted: boolean;
};

type ScriptedReply =
	| { kind: "text"; text: string; delayMs?: number; usage?: Partial<AssistantMessage["usage"]> }
	| {
			kind: "toolCalls";
			calls: Array<{ name: string; arguments: Record<string, unknown> }>;
			delayMs?: number;
			usage?: Partial<AssistantMessage["usage"]>;
	  };

type HarnessOptions = {
	settings?: Record<string, unknown>;
	customTools?: any[];
	extraTools?: string[];
	existingSessionFile?: string;
	existingCwd?: string;
	onRequest: (req: CapturedRequest, signal?: AbortSignal) => ScriptedReply | Promise<ScriptedReply>;
};

const tempDirs: string[] = [];
const originalAgentDir = process.env.PI_CODING_AGENT_DIR;

afterEach(() => {
	if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

function extractText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((part) => {
			if (!part || typeof part !== "object") return "";
			if ("text" in part && typeof part.text === "string") return part.text;
			if ("arguments" in part && part.arguments !== undefined) return JSON.stringify(part.arguments);
			return "";
		})
		.join("\n");
}

function extractSystemAndTools(messages: readonly any[]): { systemPrompt: string; toolNames: string[] } {
	const parts: string[] = [];
	const sections = new Map<string, string>();
	const tools = new Set<string>();
	for (const msg of messages) {
		if (msg?.role !== "system") continue;
		const text = extractText(msg.content);
		if (text) parts.push(text);
		if (msg.sections && typeof msg.sections === "object") {
			for (const [key, val] of Object.entries(msg.sections)) {
				if (val === null) sections.delete(key);
				else if (typeof val === "string") sections.set(key, val);
			}
		}
		if (Array.isArray(msg.toolsAdded)) {
			for (const tool of msg.toolsAdded) {
				if (typeof tool?.name === "string") tools.add(tool.name);
			}
		}
		if (Array.isArray(msg.toolsRemoved)) {
			for (const tool of msg.toolsRemoved) {
				if (typeof tool?.name === "string") tools.delete(tool.name);
			}
		}
	}
	for (const val of sections.values()) parts.push(val);
	return { systemPrompt: parts.join("\n\n"), toolNames: Array.from(tools) };
}

function classifyRequest(toolNames: string[]): RequestKind {
	if (toolNames.includes("record_observations")) return "observer";
	if (toolNames.includes("record_reflections")) return "reflector";
	if (toolNames.includes("edit_working_context")) return "curator";
	return "foreground";
}

function makeAssistantMessage(reply: ScriptedReply): AssistantMessage {
	const usage = {
		input: reply.usage?.input ?? 100,
		output: reply.usage?.output ?? 40,
		cacheRead: reply.usage?.cacheRead ?? 0,
		cacheWrite: reply.usage?.cacheWrite ?? 0,
		totalTokens: (reply.usage?.input ?? 100) + (reply.usage?.output ?? 40),
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	if (reply.kind === "text") {
		return {
			role: "assistant",
			content: [{ type: "text", text: reply.text }],
			api: "openai-completions",
			provider: PROVIDER_ID,
			model: MODEL_ID,
			usage,
			stopReason: "stop",
			timestamp: Date.now(),
		};
	}
	return {
		role: "assistant",
		content: reply.calls.map((call, idx) => ({
			type: "toolCall" as const,
			id: `call_${Date.now()}_${idx}`,
			name: call.name,
			arguments: call.arguments,
		})),
		api: "openai-completions",
		provider: PROVIDER_ID,
		model: MODEL_ID,
		usage,
		stopReason: "toolUse",
		timestamp: Date.now(),
	};
}

async function createRealHarness(options: HarnessOptions) {
	const root = options.existingCwd
		? resolve(options.existingCwd, "..")
		: mkdtempSync(join(tmpdir(), "pi-amnesia-e2e-"));
	if (!options.existingCwd) tempDirs.push(root);
	const cwd = options.existingCwd ?? join(root, "project");
	const agentDir = join(root, "agent");
	const sessionsDir = join(root, "sessions");
	mkdirSync(join(cwd, ".pi"), { recursive: true });
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(sessionsDir, { recursive: true });
	process.env.PI_CODING_AGENT_DIR = agentDir;

	if (options.settings) {
		writeFileSync(join(cwd, ".pi", "settings.json"), JSON.stringify({ "pi-amnesia": options.settings }, null, 2));
	}

	const requests: CapturedRequest[] = [];
	let inflight = 0;

	const credentials = new InMemoryCredentialStore();
	const runtime = await ModelRuntime.create({
		credentials,
		modelsStore: new InMemoryModelsStore(),
		modelsPath: null,
		refreshOnCreate: false,
	});

	runtime.registerProvider(PROVIDER_ID, {
		api: "openai-completions",
		baseUrl: "http://127.0.0.1.invalid",
		apiKey: "mock-key",
		models: [
			{
				id: MODEL_ID,
				name: "Mock Amnesia Model",
				api: "openai-completions",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 128_000,
				maxTokens: 8_192,
			},
		],
		streamSimple: (_model, context, streamOpts) => {
			const stream = createAssistantMessageEventStream();
			const rawMessages = structuredClone(context.messages ?? []);
			const { systemPrompt, toolNames } = extractSystemAndTools(rawMessages);
			const captured: CapturedRequest = {
				index: requests.length,
				kind: classifyRequest(toolNames),
				toolNames,
				systemPrompt,
				messages: rawMessages,
				aborted: false,
			};
			requests.push(captured);
			inflight++;

			const signal = streamOpts?.signal;
			const onAbort = () => {
				captured.aborted = true;
			};
			signal?.addEventListener("abort", onAbort, { once: true });

			void (async () => {
				try {
					const reply = await options.onRequest(captured, signal);
					if (reply.delayMs && reply.delayMs > 0) {
						await new Promise<void>((resolveDelay) => {
							const timer = setTimeout(resolveDelay, reply.delayMs);
							signal?.addEventListener(
								"abort",
								() => {
									clearTimeout(timer);
									resolveDelay();
								},
								{ once: true },
							);
						});
					}
					if (signal?.aborted) {
						const abortedMsg: AssistantMessage = {
							role: "assistant",
							content: [],
							api: "openai-completions",
							provider: PROVIDER_ID,
							model: MODEL_ID,
							usage: {
								input: 0,
								output: 0,
								cacheRead: 0,
								cacheWrite: 0,
								totalTokens: 0,
								cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
							},
							stopReason: "aborted",
							errorMessage: "aborted",
							timestamp: Date.now(),
						};
						stream.push({ type: "error", reason: "aborted", error: abortedMsg });
						stream.end(abortedMsg);
						return;
					}
					const message = makeAssistantMessage(reply);
					stream.push({ type: "start", partial: message });
					const reason = message.stopReason === "toolUse" ? "toolUse" : "stop";
					stream.push({ type: "done", reason, message });
					stream.end(message);
				} finally {
					signal?.removeEventListener("abort", onAbort);
					inflight--;
				}
			})();

			return stream;
		},
	});

	const model = runtime.getPhysicalModel(PROVIDER_ID, MODEL_ID);
	if (!model) throw new Error("mock model failed to register");

	const settingsManager = SettingsManager.inMemory({
		retry: { enabled: false },
		cacheWarming: "off",
		enableAnalytics: false,
		compaction: { keepRecentTokens: 100 },
	});
	const resourceLoader = new DefaultResourceLoader({
		cwd,
		agentDir,
		settingsManager,
		noExtensions: false,
		additionalExtensionPaths: [EXTENSION_PATH],
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
	});
	await resourceLoader.reload();

	const sessionManager = options.existingSessionFile
		? SessionManager.open(options.existingSessionFile, sessionsDir)
		: SessionManager.create(cwd, sessionsDir);

	const customToolNames = (options.customTools ?? []).map((t) => t.name);
	const { session, extensionsResult } = await createAgentSession({
		cwd,
		agentDir,
		modelRuntime: runtime,
		model,
		thinkingLevel: "off",
		settingsManager,
		sessionManager,
		resourceLoader,
		tools: [
			"recall",
			"working_context",
			"archive_save",
			"archive_search",
			...customToolNames,
			...(options.extraTools ?? []),
		],
		customTools: options.customTools ?? [],
	});

	if (extensionsResult.errors.length > 0) {
		throw new Error(`extension load failed: ${JSON.stringify(extensionsResult.errors)}`);
	}
	const extensionErrors: unknown[] = [];
	await session.bindExtensions({ mode: "print", onError: (err) => extensionErrors.push(err) });

	async function waitForWorkers(timeoutMs = 5_000): Promise<void> {
		const deadline = Date.now() + timeoutMs;
		let quiet = 0;
		let lastCount = requests.length;
		while (Date.now() < deadline) {
			if (inflight === 0 && requests.length === lastCount) {
				quiet++;
				if (quiet >= 6) return;
			} else {
				quiet = 0;
				lastCount = requests.length;
			}
			await new Promise((r) => setTimeout(r, 20));
		}
		throw new Error(`workers did not settle (inflight=${inflight}, requests=${requests.length})`);
	}

	return {
		cwd,
		root,
		sessionsDir,
		session,
		sessionManager,
		requests,
		extensionErrors,
		waitForWorkers,
		dispose: async () => {
			session.dispose();
			await runtime.settleCredentialWrites();
		},
	};
}

function extractSourceEntryIdsFromPrompt(text: string): string[] {
	const matches = text.matchAll(/\[Source entry id:\s*([^\]]+)\]/g);
	return Array.from(new Set(Array.from(matches, (m) => m[1].trim())));
}

function extractObservationIdsFromPrompt(text: string): string[] {
	const matches = text.matchAll(/\b([a-f0-9]{12})\b/g);
	return Array.from(new Set(Array.from(matches, (m) => m[1])));
}

describe("pi-amnesia black-box behavioral contract (dist/index.ts in real Pi AgentSession)", () => {
	beforeAll(() => {
		assertFreshDistBundle();
	});

	it("Journey 1: arrival compression preserves errors, exempts read, and recall recovers exact originals", async () => {
		const logLines: string[] = [];
		for (let i = 1; i <= 140; i++) {
			if (i === 42) logLines.push("INFO step 42 token=LINE_042_SECRET_TOKEN_XYZ payload=keep-me-recoverable");
			else if (i === 95) logLines.push("ERROR: E_UNIQUE_FAIL_901 database handshake timed out");
			else logLines.push(`INFO worker tick #${i} status=ok details=${"x".repeat(40)}`);
		}
		const hugeLog = logLines.join("\n");
		const hugeRead = Array.from(
			{ length: 140 },
			(_, i) => `const line_${i} = "${i === 70 ? "READ_UNCOMPRESSED_MARKER_777" : "normal_source_code_padding_text"}";`,
		).join("\n");

		const emitLogTool = {
			name: "bash",
			label: "Bash",
			description: "Emit a large command log",
			parameters: Type.Object({}),
			async execute() {
				return { content: [{ type: "text", text: hugeLog }], details: {} };
			},
		};
		const fakeReadTool = {
			name: "read",
			label: "Read",
			description: "Read a large file",
			parameters: Type.Object({}),
			async execute() {
				return { content: [{ type: "text", text: hugeRead }], details: {} };
			},
		};

		let foregroundTurn = 0;
		let recallIdOutput = "";
		let recallQueryOutput = "";
		let compressedId = "";

		const harness = await createRealHarness({
			settings: {
				arrivalCompressAfterTokens: 500,
				observeAfterTokens: 500_000,
				compactAfterTokens: 500_000,
				memoryPressureRatio: 0,
			},
			customTools: [emitLogTool, fakeReadTool],
			onRequest: (req) => {
				if (req.kind !== "foreground") return { kind: "text", text: "ok" };
				foregroundTurn++;
				if (foregroundTurn === 1) {
					return {
						kind: "toolCalls",
						calls: [
							{ name: "bash", arguments: {} },
							{ name: "read", arguments: {} },
						],
					};
				}
				if (foregroundTurn === 2) {
					return { kind: "text", text: "Captured both outputs." };
				}
				if (foregroundTurn === 3) {
					// On the next user prompt, bash output must arrive compressed while read stays uncompressed.
					const bashMsg = req.messages.find((m) => m.role === "toolResult" && m.toolName === "bash");
					const bashText = extractText(bashMsg?.content);
					const match = bashText.match(/recall id=([a-f0-9]{10})/);
					if (match) compressedId = match[1];
					return {
						kind: "toolCalls",
						calls: [
							{ name: "recall", arguments: { id: compressedId || "0000000000", offset: 1, limit: 200 } },
							{ name: "recall", arguments: { query: "LINE_042_SECRET_TOKEN_XYZ" } },
						],
					};
				}
				if (foregroundTurn === 4) {
					const recallMsgs = req.messages.filter((m) => m.role === "toolResult" && m.toolName === "recall");
					recallIdOutput = extractText(recallMsgs[0]?.content);
					recallQueryOutput = extractText(recallMsgs[1]?.content);
					return { kind: "text", text: "Recovered originals via recall." };
				}
				return { kind: "text", text: "done" };
			},
		});

		try {
			await harness.session.prompt("Run bash and read tools.");
			await harness.session.prompt("Verify compression and recall the original log.");
			await harness.waitForWorkers();

			const secondUserReq = harness.requests.filter((r) => r.kind === "foreground")[2];
			const bashMsg = secondUserReq.messages.find((m) => m.role === "toolResult" && m.toolName === "bash");
			const readMsg = secondUserReq.messages.find((m) => m.role === "toolResult" && m.toolName === "read");
			const bashText = extractText(bashMsg?.content);
			const readText = extractText(readMsg?.content);

			expect(bashText).toContain("[compressed log:");
			expect(bashText).toContain("E_UNIQUE_FAIL_901");
			expect(bashText.length).toBeLessThan(hugeLog.length);
			expect(compressedId).toMatch(/^[a-f0-9]{10}$/);

			// Fresh file reads must stay exempt from arrival compression.
			expect(readText).toContain("READ_UNCOMPRESSED_MARKER_777");
			expect(readText).not.toContain("[compressed ");

			// Lossless recall by 10-char compressed ID and by full-text query.
			expect(recallIdOutput).toContain("LINE_042_SECRET_TOKEN_XYZ");
			expect(recallIdOutput).toContain("E_UNIQUE_FAIL_901");
			expect(recallQueryOutput).toContain("LINE_042_SECRET_TOKEN_XYZ");
			expect(harness.extensionErrors).toEqual([]);
		} finally {
			await harness.dispose();
		}
	});

	it("Journey 2: observer covers turns, compaction folds safely with supersession, and 12-char recall works", async () => {
		let observerRun = 0;
		let reflectorRun = 0;
		let recalledMemoryOutput = "";
		let firstMemoryId = "";

		const harness = await createRealHarness({
			settings: {
				observeAfterTokens: 60,
				reflectAfterTokens: 0,
				compactAfterTokens: 100_000,
				memoryPressureRatio: 0,
				arrivalCompressAfterTokens: 0,
			},
			onRequest: (req) => {
				if (req.kind === "observer") {
					const userText = extractText(req.messages.at(-1)?.content);
					const ids = extractSourceEntryIdsFromPrompt(userText);
					if (ids.length === 0 || req.messages.some((m) => m.role === "toolResult")) {
						return { kind: "text", text: "Observation pass complete." };
					}
					observerRun++;
					const isSecond = userText.includes("canary-rollout");
					return {
						kind: "toolCalls",
						calls: [
							{
								name: "record_observations",
								arguments: {
									observations: [
										{
											timestamp: `2026-12-17 12:0${observerRun}`,
											content: isSecond
												? "Correction: deployment switched to canary-rollout (drop blue-green)."
												: "Initial rule: use blue-green deployment strategy.",
											relevance: "high",
											sourceEntryIds: [ids[0]],
										},
									],
								},
							},
						],
					};
				}
				if (req.kind === "reflector") {
					if (req.messages.some((m) => m.role === "toolResult")) {
						return { kind: "text", text: "Reflection pass complete." };
					}
					reflectorRun++;
					const userText = extractText(req.messages.at(-1)?.content);
					const obsIds = extractObservationIdsFromPrompt(userText);
					return {
						kind: "toolCalls",
						calls: [
							{
								name: "record_reflections",
								arguments: {
									reflections: [
										{
											content: "Deployment strategy is canary-rollout (superseded blue-green).",
											supportingObservationIds: obsIds.slice(0, 2),
											date: "2026-12-17",
										},
									],
								},
							},
						],
					};
				}
				if (req.kind === "curator") {
					return { kind: "text", text: "No working context edits needed." };
				}
				// Foreground
				const lastMsg = req.messages.at(-1);
				if (lastMsg?.role === "toolResult" && lastMsg.toolName === "recall") {
					recalledMemoryOutput = extractText(lastMsg.content);
					return { kind: "text", text: "Verified memory recall." };
				}
				const lastUserText = extractText(lastMsg?.content);
				if (lastUserText.includes("RECALL_MEMORY_NOW") && firstMemoryId) {
					return {
						kind: "toolCalls",
						calls: [{ name: "recall", arguments: { id: firstMemoryId } }],
					};
				}
				return { kind: "text", text: `Acknowledged: ${lastUserText.slice(0, 40)}` };
			},
		});

		try {
			await harness.session.prompt(`Decision 1: use blue-green deployment. ${"padding ".repeat(60)}`);
			await harness.waitForWorkers();
			await harness.session.prompt(
				`Correction: switch to canary-rollout and retire blue-green. ${"padding ".repeat(60)}`,
			);
			await harness.waitForWorkers();
			await harness.session.prompt(`Follow-up turn before compaction. ${"padding ".repeat(40)}`);
			await harness.waitForWorkers();

			await harness.session.compact();
			await harness.waitForWorkers();

			const branch = harness.sessionManager.getBranch();
			const compaction = branch.findLast((e: any) => e.type === "compaction") as any;
			expect(compaction).toBeDefined();
			expect(compaction.details?.type).toBe("amnesia.folded");
			expect(compaction.summary).toContain("canary-rollout");
			expect(reflectorRun).toBeGreaterThanOrEqual(1);

			// Extract a 12-char observation ID from the ledger and recall its original source entry.
			const obsEntry = branch.find((e: any) => e.customType === "amnesia.observations.recorded") as any;
			firstMemoryId = obsEntry?.data?.observations?.[0]?.id ?? "";
			expect(firstMemoryId).toMatch(/^[a-f0-9]{12}$/);

			await harness.session.prompt("RECALL_MEMORY_NOW");
			await harness.waitForWorkers();
			expect(recalledMemoryOutput).toContain("blue-green");
			expect(harness.extensionErrors).toEqual([]);
		} finally {
			await harness.dispose();
		}
	});

	it("Journey 3: memory pressure warning fires once, stays deduped across retained tail, and stays out of observer/recall", async () => {
		const observerInputs: string[] = [];
		let recallSearchOutput = "";

		const harness = await createRealHarness({
			settings: {
				observeAfterTokens: 80,
				reflectAfterTokens: 0,
				compactAfterTokens: 400,
				memoryPressureRatio: 0.5,
				arrivalCompressAfterTokens: 0,
			},
			onRequest: (req) => {
				if (req.kind === "observer") {
					const userText = extractText(req.messages.at(-1)?.content);
					observerInputs.push(userText);
					if (req.messages.some((m) => m.role === "toolResult")) {
						return { kind: "text", text: "done" };
					}
					const ids = extractSourceEntryIdsFromPrompt(userText);
					if (ids.length === 0) return { kind: "text", text: "nothing to record" };
					return {
						kind: "toolCalls",
						calls: [
							{
								name: "record_observations",
								arguments: {
									observations: [
										{
											timestamp: "2026-12-17 12:10",
											content: "User discussed migration planning.",
											relevance: "medium",
											sourceEntryIds: [ids[0]],
										},
									],
								},
							},
						],
					};
				}
				if (req.kind === "reflector" || req.kind === "curator") {
					return { kind: "text", text: "ok" };
				}
				const lastMsg = req.messages.at(-1);
				if (lastMsg?.role === "toolResult" && lastMsg.toolName === "recall") {
					recallSearchOutput = extractText(lastMsg.content);
					return { kind: "text", text: "Searched recall." };
				}
				if (extractText(lastMsg?.content).includes("SEARCH_FOR_WARNING")) {
					return {
						kind: "toolCalls",
						calls: [{ name: "recall", arguments: { query: "compaction is approaching" } }],
					};
				}
				return { kind: "text", text: "Noted." };
			},
		});

		try {
			// Turn 1: cross 50% of 400 tokens (~250 tokens), stay under 400.
			await harness.session.prompt(`Migration step one ${"alpha ".repeat(160)}`);
			await harness.waitForWorkers();

			// Turn 2: warning should be injected on before_agent_start.
			await harness.session.prompt("Short follow-up asking status.");
			await harness.waitForWorkers();

			// Turn 3: warning must NOT fire a second time in the same compaction window.
			await harness.session.prompt("SEARCH_FOR_WARNING");
			await harness.waitForWorkers();

			const branch = harness.sessionManager.getBranch();
			const warnings = branch.filter((e: any) => e.customType === "amnesia.compaction.pressure");
			expect(warnings).toHaveLength(1);

			// Observer must never see amnesia's internal pressure warning.
			for (const input of observerInputs) {
				expect(input).not.toContain("compaction is approaching");
			}
			// recall({ query }) must never return the internal warning as a search hit.
			expect(recallSearchOutput).not.toContain("compaction is approaching");
			expect(harness.extensionErrors).toEqual([]);
		} finally {
			await harness.dispose();
		}
	});

	it("Journey 4: working_context persists across compaction, reflector owns managed blocks, and model writes stay in notes", async () => {
		let curated = false;
		const pinnedProjectLineId = lineIdForContent("project", "Deploy via canary pipeline");

		const harness = await createRealHarness({
			settings: {
				observeAfterTokens: 60,
				reflectAfterTokens: 0,
				compactAfterTokens: 100_000,
				memoryPressureRatio: 0,
				arrivalCompressAfterTokens: 0,
			},
			onRequest: (req) => {
				if (req.kind === "observer") {
					if (req.messages.some((m) => m.role === "toolResult")) return { kind: "text", text: "done" };
					const userText = extractText(req.messages.at(-1)?.content);
					const ids = extractSourceEntryIdsFromPrompt(userText);
					if (ids.length === 0) return { kind: "text", text: "empty" };
					return {
						kind: "toolCalls",
						calls: [
							{
								name: "record_observations",
								arguments: {
									observations: [
										{
											timestamp: "2026-12-17 12:15",
											content: "Project uses strict TypeScript and canary deployments.",
											relevance: "high",
											sourceEntryIds: [ids[0]],
										},
									],
								},
							},
						],
					};
				}
				if (req.kind === "reflector") {
					const recToolResult = req.messages.find(
						(m) => m.role === "toolResult" && m.toolName === "record_reflections",
					);
					if (recToolResult) return { kind: "text", text: "done" };
					const userText = extractText(req.messages.at(-1)?.content);
					const obsIds = extractObservationIdsFromPrompt(userText);
					curated = true;
					return {
						kind: "toolCalls",
						calls: [
							{
								name: "record_reflections",
								arguments: {
									reflections: [
										{
											content: "Deploy via canary pipeline",
											supportingObservationIds: obsIds.slice(0, 1),
											pin: "project",
										},
									],
								},
							},
						],
					};
				}
				if (req.kind === "curator") {
					if (req.messages.some((m) => m.role === "toolResult") || curated) return { kind: "text", text: "done" };
					curated = true;
					return {
						kind: "toolCalls",
						calls: [
							{
								name: "edit_working_context",
								arguments: {
									edits: [{ action: "add", block: "project", content: "Deploy via canary pipeline" }],
								},
							},
						],
					};
				}
				// Foreground
				const lastMsg = req.messages.at(-1);
				if (lastMsg?.role === "toolResult") return { kind: "text", text: "Working context saved." };
				const lastUserText = extractText(lastMsg?.content);
				if (lastUserText.includes("SEED_WORKING_CONTEXT")) {
					return {
						kind: "toolCalls",
						calls: [
							{ action: "add", block: "notes", content: "Model-only scratch note 77" },
							{ action: "add", block: "task", content: "Verify working context continuity" },
						].map((args) => ({ name: "working_context", arguments: args })),
					};
				}
				if (lastUserText.includes("RETIRE_PROJECT_PIN")) {
					return {
						kind: "toolCalls",
						calls: [
							{
								name: "working_context",
								arguments: {
									action: "retire",
									block: "project",
									lineId: pinnedProjectLineId,
									reason: "contradicts recent conversation",
								},
							},
						],
					};
				}
				return { kind: "text", text: "Understood." };
			},
		});

		try {
			await harness.session.prompt(`SEED_WORKING_CONTEXT ${"context ".repeat(60)}`);
			await harness.waitForWorkers();
			await harness.session.prompt(`Remember we deploy via canary pipeline. ${"context ".repeat(60)}`);
			await harness.waitForWorkers();

			await harness.session.compact();
			await harness.waitForWorkers();

			// Next foreground turn must see BOTH the model-only note AND the automated project block update.
			await harness.session.prompt("Check current working context in system prompt.");
			await harness.waitForWorkers();

			const lastForeground = harness.requests.filter((r) => r.kind === "foreground").at(-1)!;
			expect(lastForeground.systemPrompt).toContain("Model-only scratch note 77");
			expect(lastForeground.systemPrompt).toContain("Deploy via canary pipeline");
			// The model's `add` on `task` was rejected: it never reaches the prompt or the branch.
			expect(lastForeground.systemPrompt).not.toContain("Verify working context continuity");
			const foldedBeforeRetire = foldWorkingContext(harness.sessionManager.getBranch() as Entry[]);
			expect(foldedBeforeRetire.blocks.task).toEqual([]);
			// Pinned reflection lives in `<amnesia_project>` without duplicating into `## Reflections` of the summary.
			const compactEntry = harness.sessionManager.getBranch().findLast((e) => e.type === "compaction") as
				| { summary?: string; details?: { reflections?: Array<{ content: string }> } }
				| undefined;
			expect(compactEntry?.summary).not.toContain("## Reflections");
			expect(compactEntry?.details?.reflections?.some((r) => r.content.includes("Deploy via canary pipeline"))).toBe(
				true,
			);
			// Working-context curation runs inside Reflector — zero separate Curator LLM requests.
			expect(harness.requests.filter((r) => r.kind === "curator")).toHaveLength(0);

			// Retiring a reflector-pinned managed line is allowed and removes it from the prompt.
			await harness.session.prompt("RETIRE_PROJECT_PIN it contradicts recent conversation.");
			await harness.waitForWorkers();
			await harness.session.prompt("Check current working context after retirement.");
			await harness.waitForWorkers();

			const afterRetire = harness.requests.filter((r) => r.kind === "foreground").at(-1)!;
			expect(afterRetire.systemPrompt).not.toContain("Deploy via canary pipeline");
			expect(afterRetire.systemPrompt).toContain("Model-only scratch note 77");
			const retireEntry = harness.sessionManager
				.getBranch()
				.findLast(
					(e) =>
						e.type === "custom" &&
						e.customType === AMNESIA_WORKING_CONTEXT_UPDATED &&
						(e.data as { author?: string })?.author === "model",
				) as { data?: { edits?: Array<Record<string, unknown>> } } | undefined;
			expect(retireEntry?.data?.edits).toEqual([
				expect.objectContaining({ kind: "retire", block: "project", lineId: pinnedProjectLineId }),
			]);
			const foldedAfterRetire = foldWorkingContext(harness.sessionManager.getBranch() as Entry[]);
			expect(foldedAfterRetire.blocks.project.some((line) => line.lineId === pinnedProjectLineId)).toBe(false);
			expect(foldedAfterRetire.modelRejectedContents.has("deploy via canary pipeline")).toBe(true);
			expect(harness.extensionErrors).toEqual([]);
		} finally {
			await harness.dispose();
		}
	});

	it("Journey 5: project archive saves pages, rejects reserved index, and searches past corrupt siblings", async () => {
		let indexRejection = "";
		let searchResult = "";
		let listResult = "";
		let step = 0;

		const harness = await createRealHarness({
			settings: { observeAfterTokens: 500_000, compactAfterTokens: 500_000, memoryPressureRatio: 0 },
			onRequest: (req) => {
				if (req.kind !== "foreground") return { kind: "text", text: "ok" };
				step++;
				if (step === 1) {
					return {
						kind: "toolCalls",
						calls: [
							{
								name: "archive_save",
								arguments: {
									id: "deploy-plan",
									title: "Canary Deploy Plan",
									content: "Roll out canary to 5% traffic first, then verify error rate.",
								},
							},
							{
								name: "archive_save",
								arguments: { id: "index", title: "Should Fail", content: "Must not overwrite INDEX.md" },
							},
						],
					};
				}
				if (step === 2) {
					const results = req.messages.filter((m) => m.role === "toolResult" && m.toolName === "archive_save");
					indexRejection = extractText(results[1]?.content);
					return { kind: "text", text: "Saved deploy-plan." };
				}
				if (step === 3) {
					return {
						kind: "toolCalls",
						calls: [
							{ name: "archive_search", arguments: { query: "5% traffic" } },
							{ name: "archive_search", arguments: { list: true } },
						],
					};
				}
				if (step === 4) {
					const results = req.messages.filter((m) => m.role === "toolResult" && m.toolName === "archive_search");
					searchResult = extractText(results[0]?.content);
					listResult = extractText(results[1]?.content);
					return { kind: "text", text: "Searched archive." };
				}
				return { kind: "text", text: "done" };
			},
		});

		try {
			await harness.session.prompt("Save deploy plan and test reserved index id.");

			const archiveDir = join(harness.cwd, ".pi", "amnesia", "archive");
			expect(existsSync(join(archiveDir, "deploy-plan.md"))).toBe(true);
			expect(existsSync(join(archiveDir, "INDEX.md"))).toBe(true);
			expect(readFileSync(join(archiveDir, "INDEX.md"), "utf8")).toContain("deploy-plan");
			expect(indexRejection.toLowerCase()).toContain("reserved");

			// Plant an oversized corrupt file alongside healthy pages.
			writeFileSync(join(archiveDir, "broken-oversized.md"), `# Broken\n\n${"Z".repeat(75_000)}`);

			await harness.session.prompt("Search and list the project archive.");
			expect(searchResult).toContain("deploy-plan");
			expect(searchResult).toContain("5% traffic");
			expect(listResult).toContain("deploy-plan");
			expect(harness.extensionErrors).toEqual([]);
		} finally {
			await harness.dispose();
		}
	});

	it("Journey 6: legacy context_edit sessions strip stale signed thinking, recall works, and dispose aborts in-flight workers", async () => {
		const root = mkdtempSync(join(tmpdir(), "pi-amnesia-legacy-"));
		tempDirs.push(root);
		const cwd = join(root, "project");
		const sessionsDir = join(root, "sessions");
		mkdirSync(join(cwd, ".pi"), { recursive: true });
		mkdirSync(sessionsDir, { recursive: true });

		// Create a real Pi session JSONL with a legacy context_edit eviction marker + signed thinking block.
		const seedSession = SessionManager.create(cwd, sessionsDir);
		seedSession.appendMessage({
			role: "user",
			content: [{ type: "text", text: "Run legacy diagnostics" }],
			timestamp: Date.now() - 5_000,
		});
		seedSession.appendMessage({
			role: "assistant",
			content: [{ type: "toolCall", id: "call_legacy_1", name: "bash", arguments: { command: "diag" } }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet",
			usage: {
				input: 10,
				output: 10,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 20,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "toolUse",
			timestamp: Date.now() - 4_000,
		});
		const toolResultEntryId = seedSession.appendMessage({
			role: "toolResult",
			toolCallId: "call_legacy_1",
			toolName: "bash",
			content: [{ type: "text", text: "LEGACY_ORIGINAL_PAYLOAD_555\nline 2 of legacy output" }],
			isError: false,
			timestamp: Date.now() - 3_000,
		});
		// Persist a legacy eviction context_edit referencing that toolResult entry.
		seedSession.appendContextEdit(toolResultEntryId, {
			content: [
				{
					type: "text",
					text: `[amnesia · bash · 2 lines · evicted — call recall id=${toolResultEntryId} to restore]`,
				},
			],
		});
		seedSession.appendMessage({
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "old private reasoning", thinkingSignature: "sig_stale_abc" } as any,
				{ type: "text", text: "Legacy turn finished." },
			],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet",
			usage: {
				input: 10,
				output: 10,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 20,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.now() - 2_000,
		});
		const sessionFile = seedSession.getSessionFile();
		expect(sessionFile).toBeTruthy();

		let recalledLegacy = "";
		let observerStartedResolve: (() => void) | undefined;
		const observerStarted = new Promise<void>((r) => {
			observerStartedResolve = r;
		});

		const harness = await createRealHarness({
			existingCwd: cwd,
			existingSessionFile: sessionFile!,
			settings: {
				observeAfterTokens: 50,
				reflectAfterTokens: 0,
				compactAfterTokens: 100_000,
				consolidateWhenIdle: true,
				memoryPressureRatio: 0,
				arrivalCompressAfterTokens: 0,
			},
			onRequest: (req) => {
				if (req.kind === "observer") {
					observerStartedResolve?.();
					return { kind: "text", text: "slow observer", delayMs: 2_000 };
				}
				const lastMsg = req.messages.at(-1);
				if (lastMsg?.role === "toolResult" && lastMsg.toolName === "recall") {
					recalledLegacy = extractText(lastMsg.content);
					return { kind: "text", text: "Legacy payload restored." };
				}
				if (extractText(lastMsg?.content).includes("INTERRUPT_OBSERVER")) {
					return { kind: "text", text: "Interrupted idle observer cleanly." };
				}
				return {
					kind: "toolCalls",
					calls: [{ name: "recall", arguments: { id: toolResultEntryId } }],
				};
			},
		});

		await harness.session.prompt(`Restore legacy entry ${"padding ".repeat(60)}`);

		// 1. Verify stale signed thinking after the legacy [amnesia ...] marker was stripped on the outgoing request.
		const firstForeground = harness.requests.find((r) => r.kind === "foreground")!;
		const priorAssistant = firstForeground.messages.find(
			(m) => m.role === "assistant" && extractText(m.content).includes("Legacy turn finished."),
		);
		expect(priorAssistant).toBeDefined();
		const hasSignedThinking = (priorAssistant.content as any[]).some(
			(b) => b.type === "thinking" && b.thinkingSignature === "sig_stale_abc",
		);
		expect(hasSignedThinking).toBe(false);

		// 2. Verify recall by 8-char entry ID recovered the original un-evicted text.
		expect(recalledLegacy).toContain("LEGACY_ORIGINAL_PAYLOAD_555");

		// 3. Starting a new agent run while an idle observer is in-flight must abort the observer cleanly.
		await Promise.race([observerStarted, new Promise((r) => setTimeout(r, 500))]);
		await harness.session.prompt("INTERRUPT_OBSERVER");
		const observerReq = harness.requests.find((r) => r.kind === "observer");
		expect(observerReq).toBeDefined();
		expect(observerReq!.aborted).toBe(true);

		// 4. Disposing the session tears down cleanly with zero extension errors.
		await harness.dispose();
		expect(harness.extensionErrors).toEqual([]);
	});
});
