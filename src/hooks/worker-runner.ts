import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { runObserver } from "../agents/observer/agent.js";
import type { StreamableModelRegistry } from "../agents/worker-stream.js";
import { debugLog, withDebugLogContext } from "../debug-log.js";
import type { ConsolidationPhase, ResolveCtx, ResolveResult, Runtime } from "../runtime.js";
import type { AmnesiaLedgerCustomType, Entry, Observation } from "../session-ledger/index.js";
import { realTokensSinceAnchor } from "../session-ledger/index.js";
import { isSessionContextActive } from "./session-context.js";

export type ResolvedModel = Extract<ResolveResult, { ok: true }>;

export type ConsolidationCtx = {
	cwd: string;
	hasUI: boolean;
	ui?: { notify: (message: string, type?: "warning" | "info" | "error") => void };
	model: unknown;
	modelRegistry: ResolveCtx["modelRegistry"];
	getContextUsage?: () => { tokens?: number | null; contextWindow?: number } | undefined;
	isSessionActive?: () => boolean;
	sessionManager: {
		getBranch: () => unknown;
		getSessionId?: () => string;
		getSessionFile?: () => string | undefined;
	};
};

export type StageOutcome = "continue" | "abort";

export type ModelResolver = {
	resolve: (stage: ConsolidationPhase) => Promise<ResolvedModel | undefined>;
	/** Resolve the configured fallback, caching it for the rest of the pass. */
	resolveFallback: (stage: ConsolidationPhase) => Promise<ResolvedModel | undefined>;
};

export function appendEntry(pi: ExtensionAPI, customType: string, data: unknown): void {
	pi.appendEntry(customType, data);
}

/**
 * Real current context tokens from the session (provider-reported usage, the
 * same basis the footer percentage uses). Falls back to undefined when the
 * host pi lacks getContextUsage or the count is unknown.
 */
export function realContextTokens(ctx: ConsolidationCtx): number | undefined {
	const usage = typeof ctx.getContextUsage === "function" ? ctx.getContextUsage() : undefined;
	const tokens = usage?.tokens;
	return typeof tokens === "number" && Number.isFinite(tokens) ? tokens : undefined;
}

/** Stage progress: the larger of the raw uncovered backlog and the provider-reported growth. */
export function stageTokens(
	entries: Entry[],
	customType: AmnesiaLedgerCustomType,
	currentTokens: number | undefined,
	rawEstimateFn: (entries: Entry[]) => number,
): number {
	const raw = rawEstimateFn(entries);
	const real = currentTokens !== undefined ? realTokensSinceAnchor(entries, customType, currentTokens) : undefined;
	return real !== undefined ? Math.max(raw, real) : raw;
}

function shouldNotifyWorker(runtime: Runtime, ctx: ConsolidationCtx): boolean {
	return runtime.config.showWorkerNotifications && ctx.hasUI;
}

export function notifyWorker(runtime: Runtime, ctx: ConsolidationCtx, message: string): void {
	if (shouldNotifyWorker(runtime, ctx)) ctx.ui?.notify(message, "info");
}

function workerHeadersFor(ctx: ConsolidationCtx, resolved: ResolvedModel): ResolvedModel {
	// Console Go (opencode.ai) rejects requests without x-opencode-session
	// (400 MissingSessionID). Mirror pi's own session headers on worker calls.
	const model = (resolved.model ?? {}) as { provider?: string; baseUrl?: string };
	if (
		model.provider !== "opencode" &&
		model.provider !== "opencode-go" &&
		!(typeof model.baseUrl === "string" && model.baseUrl.includes("opencode.ai"))
	) {
		return resolved;
	}
	const sessionId = ctx.sessionManager.getSessionId?.();
	if (!sessionId) return resolved;
	return {
		...resolved,
		headers: {
			...(resolved.headers ?? {}),
			"x-opencode-session": sessionId,
			"x-opencode-client": "pi",
		},
	};
}

/** Thinking level for the worker call: the fallback's own setting wins when the fallback is active. */
export function workerThinkingLevel(runtime: Runtime, resolved: ResolvedModel) {
	if (resolved.fallbackUsed === true) {
		return runtime.config.fallbackModel?.thinking ?? runtime.config.model?.thinking ?? "low";
	}
	return runtime.config.model?.thinking ?? "low";
}

function positiveContextWindow(model: unknown): number | undefined {
	const window = (model as { contextWindow?: unknown } | undefined)?.contextWindow;
	return typeof window === "number" && window > 0 ? window : undefined;
}

/**
 * Context window the observer chunk is sized against. Capped to the smaller of
 * primary and fallback windows so a fallback retry never receives an over-context chunk.
 */
export function observerChunkContextWindow(
	runtime: Runtime,
	ctx: ConsolidationCtx,
	resolved: ResolvedModel,
): number | undefined {
	const primary = (resolved.model as { contextWindow?: number } | undefined)?.contextWindow;
	const fallback = runtime.config.fallbackModel;
	if (!fallback) return primary;
	const fallbackModel = ctx.modelRegistry.find?.(fallback.provider, fallback.id);
	const usablePrimary = positiveContextWindow(resolved.model);
	const usableFallback = positiveContextWindow(fallbackModel);
	if (usablePrimary === undefined) return usableFallback;
	if (usableFallback === undefined) return usablePrimary;
	return Math.min(usablePrimary, usableFallback);
}

function toResolveCtx(ctx: ConsolidationCtx): ResolveCtx {
	return {
		model: ctx.model,
		modelRegistry: ctx.modelRegistry,
		hasUI: ctx.hasUI,
		ui: ctx.ui,
		isSessionActive: ctx.isSessionActive,
	};
}

function notifyModelUnavailable(
	runtime: Runtime,
	ctx: ConsolidationCtx,
	stage: ConsolidationPhase,
	reason: string,
): void {
	debugLog(`${stage}.model_unavailable`, { reason });
	if (!runtime.resolveFailureNotified && ctx.hasUI && ctx.ui) {
		ctx.ui.notify(`Amnesia: ${stage} skipped — ${reason}`, "warning");
		runtime.resolveFailureNotified = true;
	}
}

async function resolveFallbackCandidate(
	runtime: Runtime,
	ctx: ConsolidationCtx,
	stage: ConsolidationPhase,
): Promise<ResolvedModel | undefined> {
	const resolveFallbackModel = runtime.resolveFallbackModel;
	if (typeof resolveFallbackModel !== "function") {
		debugLog(`${stage}.fallback_unavailable`, { reason: "runtime exposes no resolveFallbackModel" });
		return undefined;
	}
	const result = await resolveFallbackModel.call(runtime, toResolveCtx(ctx));
	if (!result.ok) {
		debugLog(`${stage}.fallback_unavailable`, { reason: result.reason });
		return undefined;
	}
	const resolved = workerHeadersFor(ctx, { ...result, fallbackUsed: true });
	debugLog(`${stage}.fallback_active`, {
		provider: (resolved.model as { provider?: string })?.provider,
		id: (resolved.model as { id?: string })?.id,
	});
	return resolved;
}

export function makeModelResolver(runtime: Runtime, ctx: ConsolidationCtx): ModelResolver {
	let cached: ResolveResult | undefined;
	// Once the fallback proves usable, keep it for the rest of the pass so later
	// stages do not re-pay a known-broken primary.
	let fallbackActive: ResolvedModel | undefined;

	const resolve = async (stage: ConsolidationPhase): Promise<ResolvedModel | undefined> => {
		if (fallbackActive) {
			runtime.resolveFailureNotified = false;
			return fallbackActive;
		}
		cached ??= await runtime.resolveModel(toResolveCtx(ctx));
		if (ctx.isSessionActive?.() === false) return undefined;
		if (cached.ok) {
			runtime.resolveFailureNotified = false;
			return workerHeadersFor(ctx, cached);
		}
		notifyModelUnavailable(runtime, ctx, stage, cached.reason);
		return undefined;
	};

	const resolveFallback = async (stage: ConsolidationPhase): Promise<ResolvedModel | undefined> => {
		if (fallbackActive) return fallbackActive;
		fallbackActive = await resolveFallbackCandidate(runtime, ctx, stage);
		return fallbackActive;
	};

	return { resolve, resolveFallback };
}

function notifyFallbackRetry(
	ctx: ConsolidationCtx,
	stage: ConsolidationPhase,
	fallback: ResolvedModel,
	primaryError: unknown,
): void {
	const message = primaryError instanceof Error ? primaryError.message : String(primaryError);
	debugLog(`${stage}.fallback_retry`, {
		primaryError: message,
		provider: (fallback.model as { provider?: string })?.provider,
		id: (fallback.model as { id?: string })?.id,
	});
	if (ctx.hasUI && ctx.ui) {
		ctx.ui.notify(`Amnesia: ${stage} failed (${message}); retrying with fallback model`, "warning");
	}
}

export function workerStopped(ctx: ConsolidationCtx, signal?: AbortSignal): boolean {
	return signal?.aborted === true || ctx.isSessionActive?.() === false;
}

export function consolidationSignal(runtime: Runtime): AbortSignal | undefined {
	return runtime.consolidationAbortController?.signal;
}

export function wasAborted(runtime: Runtime, ctx?: ConsolidationCtx): boolean {
	return (
		runtime.sessionClosed ||
		consolidationSignal(runtime)?.aborted === true ||
		ctx?.isSessionActive?.() === false ||
		(ctx !== undefined && !isSessionContextActive(ctx))
	);
}

/**
 * Run one worker stage against the resolved primary model, retrying once with the
 * configured fallback model when the call throws.
 */
export async function runStageWithFallback<T>(
	ctx: ConsolidationCtx,
	stage: ConsolidationPhase,
	resolved: ResolvedModel,
	resolver: ModelResolver,
	work: (model: ResolvedModel) => Promise<T>,
	signal?: AbortSignal,
): Promise<T> {
	try {
		return await work(resolved);
	} catch (primaryError) {
		if (workerStopped(ctx, signal) || resolved.fallbackUsed === true) throw primaryError;
		const fallback = await resolver.resolveFallback(stage);
		if (!fallback || workerStopped(ctx, signal)) throw primaryError;
		notifyFallbackRetry(ctx, stage, fallback, primaryError);
		return await work(fallback);
	}
}

export async function resolveStageModel(
	runtime: Runtime,
	ctx: ConsolidationCtx,
	resolver: ModelResolver,
	stage: ConsolidationPhase,
): Promise<ResolvedModel | undefined> {
	const resolved = await resolver.resolve(stage);
	if (!resolved) return undefined;
	if (wasAborted(runtime, ctx)) {
		debugLog(`${stage}.aborted`, {});
		return undefined;
	}
	return resolved;
}

export async function runGuardedStage<T>(
	runtime: Runtime,
	ctx: ConsolidationCtx,
	phase: ConsolidationPhase,
	work: () => Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false }> {
	if (wasAborted(runtime, ctx)) return { ok: false };
	runtime.consolidationPhase = phase;
	try {
		const value = await work();
		return wasAborted(runtime, ctx) ? { ok: false } : { ok: true, value };
	} catch (error) {
		if (wasAborted(runtime, ctx)) return { ok: false };
		debugLog(`${phase}.error`, { errorMessage: runtime.recordConsolidationStageError(ctx, phase, error) });
		return { ok: false };
	}
}

export function debugSessionMetadata(ctx: ConsolidationCtx): { sessionId?: string; sessionFile?: string } {
	try {
		return {
			sessionId: ctx.sessionManager.getSessionId?.(),
			sessionFile: ctx.sessionManager.getSessionFile?.(),
		};
	} catch {
		return {};
	}
}

export function runWithConsolidationDebugLog(
	runtime: Runtime,
	ctx: ConsolidationCtx,
	prefix: string,
	work: () => Promise<void>,
): Promise<void> {
	const runId = `${prefix}-${Date.now().toString(36)}-${Math.random().toString(16).slice(2, 8)}`;
	const sessionMetadata = debugSessionMetadata(ctx);
	return withDebugLogContext(
		{
			enabled: runtime.config.debugLog === true,
			cwd: ctx.cwd,
			...sessionMetadata,
			runId,
		},
		work,
	);
}

export function toConsolidationCtx(ctx: ExtensionContext, runtime?: Runtime): ConsolidationCtx {
	return {
		cwd: ctx.cwd,
		hasUI: ctx.hasUI,
		ui: ctx.ui,
		model: ctx.model,
		modelRegistry: ctx.modelRegistry,
		getContextUsage: ctx.getContextUsage,
		isSessionActive: () => !runtime?.sessionClosed && isSessionContextActive(ctx),
		sessionManager: ctx.sessionManager as ConsolidationCtx["sessionManager"],
	};
}

/** Shared observer invocation used by both background consolidation and compaction catch-up. */
export function invokeObserverChunk(options: {
	runtime: Runtime;
	ctx: ConsolidationCtx;
	resolved: ResolvedModel;
	resolver: ModelResolver;
	priorReflections: string[];
	priorObservations: string[];
	chunk: string;
	allowedSourceEntryIds: string[];
	signal?: AbortSignal;
}): Promise<Observation[] | undefined> {
	const {
		runtime,
		ctx,
		resolved,
		resolver,
		priorReflections,
		priorObservations,
		chunk,
		allowedSourceEntryIds,
		signal,
	} = options;
	return runStageWithFallback(
		ctx,
		"observer",
		resolved,
		resolver,
		(worker) =>
			runObserver({
				model: worker.model as Model<Api>,
				apiKey: worker.apiKey,
				headers: worker.headers,
				env: worker.env,
				priorReflections,
				priorObservations,
				chunk,
				allowedSourceEntryIds,
				maxTurns: runtime.config.agentMaxTurns,
				maxOutputTokens: runtime.config.agentMaxTokens,
				signal,
				thinkingLevel: workerThinkingLevel(runtime, worker),
				modelRegistry: ctx.modelRegistry as StreamableModelRegistry,
			}),
		signal,
	);
}
