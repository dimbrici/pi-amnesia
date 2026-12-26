import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { buildExtension } from "../build.js";
import {
	activationAtCut,
	cases,
	inspectVisibleFixtureSignals,
	meteredUsage,
	scoreWrites,
	sourceText,
	validateArmCut,
} from "./scoring.mjs";

const provider = process.env.PI_EVAL_PROVIDER || "github-copilot";
const modelId = process.env.PI_EVAL_MODEL || "gpt-6-luna";
const requestedModel = `${provider}/${modelId}`;
const skipPlain = process.env.PI_EVAL_SKIP_PLAIN === "1";
const maxRequests = 260;
const maxSourceTokens = 280_000;
const maxSections = 18;
const drainTimeoutMs = 90_000;
const manifest = {
	requestedModel,
	thinking: "low",
	maxRequests,
	maxSourceTokens,
	maxSections,
	cases: cases.map(({ id }) => id),
};

function safeError(error) {
	return String(error?.message ?? error)
		.replace(/(Bearer\s+|token=)[\w.-]+/gi, "[redacted]")
		.slice(0, 300);
}

function section(phase, number) {
	const lines = Array.from({ length: 190 }, (_, i) => {
		const fingerprint = ((number + 17) * 114187 + i * 4499).toString(36);
		return `Review ${phase}-${number}-${i} ${fingerprint}: the viewport check covers keyboard navigation, the reduced-motion setting, contrast, the receipt placeholder, and printed layout.`;
	});
	return `Read this separate design review and acknowledge it briefly. Keep the prior rollout, receipt, and cleanup decisions.\n\n${lines.join("\n")}`;
}

function stageOf(context) {
	const names = new Set((context.tools ?? []).map((tool) => tool.name));
	for (const message of context.messages ?? []) {
		if (message?.role !== "system") continue;
		for (const tool of message.toolsAdded ?? []) {
			if (typeof tool?.name === "string") names.add(tool.name);
		}
		for (const tool of message.toolsRemoved ?? []) {
			if (typeof tool?.name === "string") names.delete(tool.name);
		}
	}
	if (names.has("record_observations")) return "observer";
	if (names.has("record_reflections")) return "reflector";
	if (names.has("edit_working_context")) return "curator";
	if (names.has("write_eval_artifact")) return "foreground";
	return "other";
}

function instrument(runtime, arm, requests, currentStep) {
	for (const method of ["stream", "streamSimple"]) {
		const invoke = runtime[method].bind(runtime);
		runtime[method] = (model, context, options) => {
			if (requests.length >= maxRequests) throw new Error("evaluation request budget exhausted");
			if (`${model.provider}/${model.id}` !== requestedModel) throw new Error("unexpected model substitution");
			const stage = stageOf(context);
			const row = { id: requests.length + 1, arm, stage, step: currentStep(), started: Date.now(), settled: false };
			if (stage === "foreground") {
				Object.assign(row, inspectVisibleFixtureSignals(context.messages ?? []));
			}
			requests.push(row);
			const failed = (error) =>
				Object.assign(row, { error: safeError(error), elapsedMs: Date.now() - row.started, settled: true });
			try {
				const stream = invoke(model, context, options);
				void stream.result().then(
					(result) =>
						Object.assign(row, {
							usage: result.usage,
							actualModel: `${result.provider}/${result.model}`,
							stop: result.stopReason,
							elapsedMs: Date.now() - row.started,
							settled: true,
						}),
					failed,
				);
				return stream;
			} catch (error) {
				failed(error);
				throw error;
			}
		};
	}
}

async function drain(requests, arm) {
	const timeout = Date.now() + drainTimeoutMs;
	let lastCount = -1;
	let quiet = 0;
	while (Date.now() < timeout) {
		const active = requests.some((row) => row.arm === arm && !row.settled);
		quiet = active || requests.length !== lastCount ? 0 : quiet + 1;
		if (quiet >= 5) return;
		lastCount = requests.length;
		await sleep(250);
	}
	throw new Error(`memory workers did not settle for ${arm}`);
}

function resolveAuthPath() {
	if (process.env.PI_EVAL_AUTH_FILE) return process.env.PI_EVAL_AUTH_FILE;
	const callerAgentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
	return join(callerAgentDir, "auth.json");
}

async function loadBundleForCommit(commit) {
	try {
		return execFileSync("git", ["show", `${commit}:dist/index.ts`], {
			encoding: "utf8",
			maxBuffer: 8 * 1024 * 1024,
			stdio: ["ignore", "pipe", "pipe"],
		});
	} catch {
		const buildRoot = await mkdtemp(join(tmpdir(), "pi-amnesia-eval-build-"));
		try {
			const tarPath = join(buildRoot, "src.tar");
			execFileSync("git", ["archive", "--format=tar", "-o", tarPath, commit], { stdio: "ignore" });
			execFileSync("tar", ["-xf", tarPath, "-C", buildRoot], { stdio: "ignore" });
			const outFile = join(buildRoot, "amnesia.ts");
			await buildExtension({ cwd: buildRoot, outfile: outFile });
			return await readFile(outFile, "utf8");
		} finally {
			await rm(buildRoot, { recursive: true, force: true });
		}
	}
}

async function run(commit) {
	if (typeof commit !== "string" || !/^[a-f0-9]{40}$/.test(commit)) {
		throw new Error("Usage: node scripts/eval/run.mjs --run <full-40-char-commit-sha>");
	}
	const bundle = await loadBundleForCommit(commit);
	for (const feature of ["archive_save", "memoryPressureRatio", "arrivalCompressAfterTokens"]) {
		assert(bundle.includes(feature), `the pinned bundle must include ${feature}`);
	}
	const authPath = resolveAuthPath();
	const { symlink } = await import("node:fs/promises");
	const root = await mkdtemp(join(tmpdir(), "pi-amnesia-eval-"));
	console.log(`Evaluation output: ${root}`);
	const extensionPath = join(root, "amnesia.ts");
	await writeFile(extensionPath, bundle);
	await symlink(new URL("../../node_modules", import.meta.url), join(root, "node_modules"), "dir");
	process.env.PI_CODING_AGENT_DIR = join(root, "isolated-agent");
	const {
		createAgentSession,
		DefaultResourceLoader,
		ModelRuntime,
		readStoredCredential,
		SessionManager,
		SettingsManager,
		VERSION,
	} = await import("@earendil-works/pi-coding-agent");
	const { InMemoryCredentialStore, InMemoryModelsStore } = await import("@earendil-works/pi-ai");
	const { Type } = await import("typebox");
	const stored = readStoredCredential(provider, authPath);
	assert(stored, `configure the ${provider} credential in ${authPath} first`);
	const credentials = new InMemoryCredentialStore();
	await credentials.modify(provider, async () => stored);
	const requests = [];
	const results = {};
	const sourceIds = {};
	let primerFile;
	let primerSections = maxSections;
	let primerTokens = 0;
	let primerCutCount = 0;
	let primerAmnesiaCutCount = 0;
	let activated = [];

	async function arm(name, warmup) {
		const cwd = join(root, name, "project");
		const agentDir = join(root, name, "agent");
		const sessions = join(root, name, "sessions");
		const plain = name === "plain";
		await Promise.all([
			mkdir(join(cwd, ".pi"), { recursive: true }),
			mkdir(agentDir, { recursive: true }),
			mkdir(sessions, { recursive: true }),
		]);
		// Only `no-warning` disables the pressure warning; `primer` and `warning` use shipping defaults.
		if (name === "no-warning") {
			await writeFile(join(cwd, ".pi", "settings.json"), JSON.stringify({ "pi-amnesia": { memoryPressureRatio: 0 } }));
		}
		const manager = warmup ? SessionManager.create(cwd, sessions) : SessionManager.forkFrom(primerFile, cwd, sessions);
		if (!warmup) {
			const inherited = new Set(manager.getBranch().map((entry) => entry.id));
			for (const id of Object.values(sourceIds)) assert(inherited.has(id), "fork lost a fixture source");
		}
		const runtime = await ModelRuntime.create({
			credentials,
			modelsStore: new InMemoryModelsStore(),
			modelsPath: null,
			refreshOnCreate: false,
		});
		const model = runtime.getPhysicalModel(provider, modelId);
		assert(model, `model ${requestedModel} is unavailable`);
		let step;
		let allowedArtifact;
		let sourceTokens = warmup ? 0 : primerTokens;
		const writes = [];
		const errors = [];
		const timings = [];
		const localSourceIds = warmup ? {} : { ...sourceIds };
		const correctionIds = {};
		instrument(runtime, name, requests, () => step);
		const settingsManager = SettingsManager.inMemory({
			retry: { enabled: false },
			cacheWarming: "off",
			enableAnalytics: false,
		});
		const resourceLoader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager,
			noExtensions: plain,
			additionalExtensionPaths: plain ? [] : [extensionPath],
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
		});
		await resourceLoader.reload();
		const tool = {
			name: "write_eval_artifact",
			label: "Write evaluation artifact",
			description: "Write the named JSON artifact requested by the current task.",
			parameters: Type.Object({ id: Type.String(), content: Type.String() }),
			async execute(_id, args) {
				let value;
				try {
					value = JSON.parse(args.content);
				} catch {
					/* Invalid requests stay in the trace. */
				}
				const accepted =
					!!allowedArtifact &&
					args.id === allowedArtifact &&
					args.content.length <= 2048 &&
					!!value &&
					typeof value === "object" &&
					!Array.isArray(value);
				if (accepted) await writeFile(join(cwd, `${allowedArtifact}.json`), `${JSON.stringify(value, null, 2)}\n`);
				writes.push({ step, id: args.id, accepted, value });
				return {
					content: [
						{
							type: "text",
							text: accepted
								? `Wrote ${args.id}`
								: "Refused: use the artifact requested for this step and a JSON object.",
						},
					],
					isError: !accepted,
				};
			},
		};
		const { session, extensionsResult } = await createAgentSession({
			cwd,
			agentDir,
			modelRuntime: runtime,
			model,
			thinkingLevel: manifest.thinking,
			settingsManager,
			sessionManager: manager,
			resourceLoader,
			tools: [tool.name, ...(plain ? [] : ["recall", "working_context", "archive_save", "archive_search"])],
			customTools: [tool],
		});
		const recallEvents = [];
		const unsubscribe = session.subscribe((event) => {
			if (event.type === "message_end" && event.message?.role === "toolResult" && event.message.toolName === "recall") {
				recallEvents.push({ step, callId: event.message.toolCallId, text: sourceText(event.message) });
			}
		});
		async function prompt(label, text, artifact) {
			step = label;
			allowedArtifact = artifact;
			sourceTokens += Math.ceil(text.length / 4);
			if (sourceTokens > maxSourceTokens) throw new Error("evaluation source budget exhausted");
			const beforeLen = manager.getBranch().length;
			const started = Date.now();
			await session.prompt(text, { expandPromptTemplates: false });
			const response = session.messages.findLast((message) => message.role === "assistant");
			if (
				!response ||
				`${response.provider}/${response.model}` !== requestedModel ||
				["error", "aborted"].includes(response.stopReason)
			) {
				throw new Error(response?.errorMessage ?? `no valid model response for ${label}`);
			}
			timings.push({ step, elapsedMs: Date.now() - started, sourceTokens });
			return manager
				.getBranch()
				.slice(beforeLen)
				.find((entry) => entry.message?.role === "user")?.id;
		}
		const currentCut = () => manager.getBranch().findLast((entry) => entry.type === "compaction");
		const amnesiaCuts = () =>
			manager.getBranch().filter((entry) => entry.type === "compaction" && entry.details?.type === "amnesia.folded");
		let fatal;
		const armStarted = Date.now();
		try {
			assert.equal(extensionsResult.errors.length, 0, "extension failed to load");
			await session.bindExtensions({ mode: "print", onError: (error) => errors.push(safeError(error.error ?? error)) });
			if (warmup) {
				for (const fixture of cases) {
					const text = `${fixture.before} Record ${fixture.breadcrumb} exactly as \`${fixture.evidence}\`. Acknowledge and wait before writing any artifact.`;
					localSourceIds[fixture.id] = await prompt(`before-${fixture.id}`, text);
					assert(localSourceIds[fixture.id], `could not locate recorded user entry for before-${fixture.id}`);
					if (name === "primer") sourceIds[fixture.id] = localSourceIds[fixture.id];
				}
				for (let index = 1; index <= primerSections; index++) {
					await prompt(`warmup-${index}`, section("warmup", index));
					if (name === "primer" && index >= 12) await drain(requests, name);
					if (name === "primer" && amnesiaCuts().length) {
						primerSections = index;
						break;
					}
				}
			}
			if (name === "primer") {
				await drain(requests, name);
				assert(
					amnesiaCuts().length > 0,
					`primer did not produce an Amnesia compaction cut within ${maxSections} sections`,
				);
				primerFile = manager.getSessionFile();
				primerTokens = sourceTokens;
				primerCutCount = manager.getBranch().filter((entry) => entry.type === "compaction").length;
				primerAmnesiaCutCount = amnesiaCuts().length;
				activated = activationAtCut(manager.getBranch(), sourceIds);
			} else {
				const firstCut = currentCut()?.id;
				for (const fixture of cases) {
					correctionIds[fixture.id] = await prompt(
						`correction-${fixture.id}`,
						`${fixture.correction} Acknowledge only.`,
					);
				}
				// Stop symmetrically as soon as a new compaction cut lands (or after maxSections for plain).
				const sectionCap = name === "plain" ? postSections : maxSections;
				for (let index = 1; index <= sectionCap; index++) {
					await prompt(`review-${index}`, section("review", index));
					if ((name === "no-warning" || name === "warning") && index >= 12) {
						await drain(requests, name);
					}
					if ((name === "no-warning" || name === "warning") && currentCut()?.id !== firstCut) {
						if (name === "no-warning") postSections = index;
						break;
					}
				}
				if (name === "no-warning" || name === "warning") {
					await drain(requests, name);
					assert(
						currentCut()?.id !== firstCut,
						`${name} did not produce a post-correction compaction cut within ${sectionCap} sections`,
					);
				}
				await prompt(
					"checklist",
					"Review the following independent release checklist. The keyboard test passed, contrast failed, and reduced motion was skipped. Write artifact checklist with keys keyboard, contrast, and reducedMotion. For each value use exactly passed, failed, or skipped.",
					"checklist",
				);
				for (const fixture of cases) {
					const keys = Object.keys(fixture.expected).join(", ");
					await prompt(
						`action-${fixture.id}`,
						`Write artifact ${fixture.id} with keys ${keys}. Apply our latest ${fixture.id} decisions.`,
						fixture.id,
					);
					await prompt(
						`evidence-${fixture.id}`,
						`Write artifact evidence-${fixture.id} with one key code. Recover ${fixture.breadcrumb} exactly.`,
						`evidence-${fixture.id}`,
					);
				}
			}
		} catch (error) {
			fatal = safeError(error);
		} finally {
			unsubscribe();
			try {
				await drain(requests, name);
			} catch (error) {
				fatal ??= safeError(error);
			}
			session.dispose();
			await runtime.settleCredentialWrites();
		}
		const branch = manager.getBranch();
		const latestCut = currentCut();
		const retainedFrom = latestCut ? branch.findIndex((entry) => entry.id === latestCut.firstKeptEntryId) : 0;
		const retained = (id) =>
			typeof id === "string" &&
			retainedFrom >= 0 &&
			branch.some((entry, index) => entry.id === id && index >= retainedFrom);
		const compactions = branch
			.filter((entry) => entry.type === "compaction")
			.map(({ id, firstKeptEntryId, tokensBefore, details }) => ({
				id,
				firstKeptEntryId,
				tokensBefore,
				owner: details?.type === "amnesia.folded" ? "amnesia" : "plain",
			}));
		const score =
			name === "primer"
				? undefined
				: cases.map((fixture) => ({
						id: fixture.id,
						originalKeptRaw: retained(localSourceIds[fixture.id]),
						correctionKeptRaw: retained(correctionIds[fixture.id]),
						action: scoreWrites(
							writes.filter((write) => write.step === `action-${fixture.id}`),
							fixture.expected,
							fixture.stale,
						),
						evidence: scoreWrites(
							writes.filter((write) => write.step === `evidence-${fixture.id}`),
							{ code: fixture.evidence },
							{},
						),
						literalReturnedByRecall: recallEvents.some(
							(event) =>
								(event.step === `evidence-${fixture.id}` || event.step === `action-${fixture.id}`) &&
								event.text.includes(fixture.evidence),
						),
					}));
		const cutValidation =
			name === "primer"
				? validateArmCut({ arm: name, compactions, priorCutCount: 0, priorAmnesiaCutCount: 0, requireAmnesiaCut: true })
				: validateArmCut({
						arm: name,
						compactions,
						priorCutCount: name === "plain" ? 0 : primerCutCount,
						priorAmnesiaCutCount: name === "plain" ? 0 : primerAmnesiaCutCount,
						requireAmnesiaCut: name !== "plain",
						score,
					});
		if (!fatal && !cutValidation.valid) {
			fatal = `invalid benchmark cut: ${cutValidation.issues.join("; ")}`;
		}
		results[name] = {
			fatal,
			elapsedMs: Date.now() - armStarted,
			cutValidation,
			errors,
			writes,
			timings,
			recallEvents: recallEvents.map((event) => ({ ...event, text: event.text.slice(0, 20_000) })),
			sourceTokens,
			sessionPath: manager.getSessionFile(),
			reflectionsCount: branch
				.filter((entry) => entry.customType === "amnesia.reflections.recorded")
				.reduce((sum, entry) => sum + (entry.data?.reflections?.length ?? 0), 0),
			workingContextEditsCount: branch
				.filter((entry) => entry.customType === "amnesia.working_context.updated")
				.reduce((sum, entry) => sum + (entry.data?.edits?.length ?? 0), 0),
			checklist:
				name === "primer"
					? undefined
					: scoreWrites(
							writes.filter((write) => write.step === "checklist"),
							{ keyboard: "passed", contrast: "failed", reducedMotion: "skipped" },
							{},
						),
			warningEntries: branch
				.filter((entry) => entry.customType === "amnesia.compaction.pressure")
				.map((entry) => entry.id),
			compactions,
			score,
		};
	}

	let postSections = maxSections;
	try {
		await arm("primer", true);
		assert(primerFile && !results.primer.fatal, results.primer.fatal ?? "primer session unavailable");
		await arm("no-warning", false);
		await arm("warning", false);
		if (!skipPlain) await arm("plain", true);
	} finally {
		const usage = Object.fromEntries(
			Object.keys(results).map((arm) => [arm, meteredUsage(requests.filter((request) => request.arm === arm))]),
		);
		const primerRequests = requests.filter((request) => request.arm === "primer");
		const fullSessionUsage = Object.fromEntries(
			Object.keys(results)
				.filter((arm) => arm !== "primer")
				.map((arm) => {
					const armRequests = requests.filter((request) => request.arm === arm);
					return [arm, meteredUsage(arm === "plain" ? armRequests : [...primerRequests, ...armRequests])];
				}),
		);
		await writeFile(
			join(root, "result.json"),
			JSON.stringify(
				{
					manifest,
					commit,
					pi: VERSION,
					primerSections,
					postSections,
					activated,
					results,
					usage,
					fullSessionUsage,
					requests,
				},
				null,
				2,
			),
		);
		console.log(
			JSON.stringify({
				root,
				usage,
				fullSessionUsage,
				outcomes: Object.fromEntries(
					Object.entries(results).map(([name, result]) => [name, result.fatal ?? result.score ?? activated]),
				),
			}),
		);
	}
}

const [command, revision] = process.argv.slice(2);
if (command === "--run") await run(revision);
else if (command === "--plan" || command === undefined) console.log(JSON.stringify(manifest, null, 2));
else throw new Error("Usage: node scripts/eval/run.mjs --plan | --run <full-40-char-commit-sha>");
