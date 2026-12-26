// Shared offline helpers and Pi SDK runner harness for scripts/eval/* suites.

import { existsSync } from "node:fs";
import { copyFile, mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

export function normalizePath(path) {
	return String(path ?? "")
		.replace(/\\/g, "/")
		.trim()
		.replace(/^(?:\.\/|\/)+/, "");
}

/**
 * Strip TypeScript/JavaScript comments without corrupting string or template
 * literals (for example URLs containing `//`).
 */
export function stripTsComments(source) {
	let out = "";
	let i = 0;
	while (i < source.length) {
		const ch = source[i];
		const next = source[i + 1];
		if (ch === "'" || ch === '"' || ch === "`") {
			const quote = ch;
			out += ch;
			i++;
			while (i < source.length) {
				const c = source[i];
				out += c;
				if (c === "\\" && i + 1 < source.length) {
					out += source[i + 1];
					i += 2;
					continue;
				}
				i++;
				if (c === quote) break;
			}
			continue;
		}
		if (ch === "/" && next === "/") {
			i += 2;
			while (i < source.length && source[i] !== "\n") i++;
			continue;
		}
		if (ch === "/" && next === "*") {
			i += 2;
			while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) i++;
			i = Math.min(i + 2, source.length);
			continue;
		}
		out += ch;
		i++;
	}
	return out;
}

export function safeError(error) {
	const text = error instanceof Error ? error.message : String(error ?? "");
	return text
		.replace(/Bearer\s+\S+/gi, "Bearer [redacted]")
		.replace(/(?:token|key|secret|password)\s*[=:]\s*\S+/gi, "[redacted]")
		.slice(0, 200);
}

export function stageOf(context) {
	const names = new Set((context?.tools ?? []).map((t) => t.name));
	for (const msg of context?.messages ?? []) {
		if (msg?.role !== "system") continue;
		for (const t of msg.toolsAdded ?? []) if (typeof t?.name === "string") names.add(t.name);
		for (const t of msg.toolsRemoved ?? []) if (typeof t?.name === "string") names.delete(t.name);
	}
	if (names.has("record_observations")) return "observer";
	if (names.has("record_reflections")) return "reflector";
	if (names.has("edit_working_context")) return "curator";
	if (names.has("write_file") || names.has("inspect_service") || names.has("run_diagnostic")) return "foreground";
	return "plain-summarizer";
}

export function instrumentRuntime(runtime, requests, getStep) {
	for (const method of ["stream", "streamSimple"]) {
		const orig = runtime[method].bind(runtime);
		runtime[method] = (m, ctx, opts) => {
			const stage = stageOf(ctx);
			const row = {
				id: requests.length + 1,
				stage,
				step: typeof getStep === "function" ? getStep() : "init",
				started: Date.now(),
				settled: false,
			};
			requests.push(row);
			let stream;
			try {
				stream = orig(m, ctx, opts);
			} catch (err) {
				Object.assign(row, {
					error: safeError(err),
					elapsedMs: Date.now() - row.started,
					settled: true,
				});
				throw err;
			}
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
						error: safeError(err),
						elapsedMs: Date.now() - row.started,
						settled: true,
					}),
			);
			return stream;
		};
	}
}

export async function drain(requests, { timeoutMs = 90_000, quietTicks = 6, tickMs = 250 } = {}) {
	const deadline = Date.now() + timeoutMs;
	let lastCount = -1;
	let quiet = 0;
	while (Date.now() < deadline) {
		const active = requests.some((r) => !r.settled);
		quiet = active || requests.length !== lastCount ? 0 : quiet + 1;
		if (quiet >= quietTicks) return;
		lastCount = requests.length;
		await sleep(tickMs);
	}
	throw new Error("workers did not settle");
}

export async function disposeSessionSafely({ unsub, requests, session, runtime, drainOptions }) {
	let drainError;
	try {
		unsub?.();
		if (requests) await drain(requests, drainOptions);
	} catch (err) {
		drainError = err;
	} finally {
		session?.dispose();
		if (runtime) await runtime.settleCredentialWrites();
	}
	if (drainError) throw drainError;
}

export function resolveEvalPaths() {
	const amnesiaDir = resolve(process.env.PI_AMNESIA_DIR || REPO_ROOT);
	const amnesiaBundle = resolve(process.env.PI_AMNESIA_BUNDLE || join(amnesiaDir, "dist/index.ts"));
	const hostAgentDir = resolve(process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi/agent"));
	const authPath = resolve(process.env.PI_EVAL_AUTH_FILE || join(hostAgentDir, "auth.json"));
	const commandCodeExtension = join(hostAgentDir, "npm/node_modules/pi-commandcode-provider/index.ts");
	const commandCodeModels = join(hostAgentDir, "commandcode-models.json");
	return {
		amnesiaDir,
		amnesiaBundle,
		hostAgentDir,
		authPath,
		commandCodeExtension,
		commandCodeModels,
	};
}

export async function loadPiSdk() {
	const [piAgent, piAi, typebox] = await Promise.all([
		import("@earendil-works/pi-coding-agent"),
		import("@earendil-works/pi-ai"),
		import("typebox"),
	]);
	return {
		createAgentSession: piAgent.createAgentSession,
		DefaultResourceLoader: piAgent.DefaultResourceLoader,
		ModelRuntime: piAgent.ModelRuntime,
		readStoredCredential: piAgent.readStoredCredential,
		SessionManager: piAgent.SessionManager,
		SettingsManager: piAgent.SettingsManager,
		InMemoryCredentialStore: piAi.InMemoryCredentialStore,
		InMemoryModelsStore: piAi.InMemoryModelsStore,
		Type: typebox.Type,
	};
}

export async function prepareProviderAgentDir(provider, agentDir, paths) {
	if (provider !== "commandcode") return [];
	if (!existsSync(paths.commandCodeExtension)) {
		throw new Error(`Missing commandcode provider extension at ${paths.commandCodeExtension}`);
	}
	if (!existsSync(paths.commandCodeModels)) {
		throw new Error(`Missing commandcode models catalog at ${paths.commandCodeModels}`);
	}
	await copyFile(paths.commandCodeModels, join(agentDir, "commandcode-models.json"));
	return [paths.commandCodeExtension];
}

export function assertCompactionCutValidity({
	armName,
	isPlain,
	compactions,
	minCompactions,
	anyRuleKeptRaw,
	rawLabel = "seeded entries",
}) {
	if (compactions.length < minCompactions) {
		throw new Error(`Arm ${armName} produced only ${compactions.length} compactions (needed ${minCompactions}).`);
	}
	if (anyRuleKeptRaw) {
		throw new Error(`Arm ${armName} kept ${rawLabel} raw past the final compaction cut.`);
	}
	if (!isPlain && !compactions.some((c) => c.owner === "amnesia")) {
		throw new Error(`Arm ${armName} delegated all compactions to plain Pi instead of pi-amnesia.`);
	}
}

export async function writeEvalReports(root, fullReport) {
	await mkdir(root, { recursive: true });
	await writeFile(join(root, "result-full.json"), JSON.stringify(fullReport, null, 2));
	const compact = {
		...fullReport,
		results: Object.fromEntries(
			Object.entries(fullReport.results).map(([k, v]) => {
				const { _debug, ...rest } = v;
				return [k, rest];
			}),
		),
	};
	await writeFile(join(root, "result.json"), JSON.stringify(compact, null, 2));
	return compact;
}
