import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, SessionCompactEvent } from "@earendil-works/pi-coding-agent";
import { runCurator } from "../agents/curator/agent.js";
import { ObserverStreamError, runObserver } from "../agents/observer/agent.js";
import { type ReflectorResult, runReflector } from "../agents/reflector/agent.js";
import { reflectionSupportCounts } from "../agents/reflector/coverage.js";
import { observationPoolMetrics } from "../agents/reflector/pool.js";
import { selectDropCandidates } from "../agents/reflector/pruning.js";
import type { StreamableModelRegistry } from "../agents/worker-stream.js";
import { resolveCompactAfterTokens, resolveObserverChunkMaxTokens, resolveWorkerMemoryMaxTokens } from "../config.js";
import { debugLog, withDebugLogContext } from "../debug-log.js";
import type { ConsolidationPhase, ResolveCtx, ResolveResult, Runtime } from "../runtime.js";
import { serializeSourceAddressedBranchEntries } from "../serialize.js";
import {
	AMNESIA_OBSERVATIONS_DROPPED,
	AMNESIA_OBSERVATIONS_RECORDED,
	AMNESIA_REFLECTIONS_RECORDED,
	AMNESIA_REFLECTIONS_SUPERSEDED,
	type AmnesiaLedgerCustomType,
	boundWorkerMemory,
	buildObservationsDroppedData,
	buildObservationsRecordedData,
	buildReflectionsRecordedData,
	buildReflectionsSupersededData,
	type Entry,
	foldLedger,
	fullProjection,
	isSourceEntry,
	latestCoverageIndex,
	latestCoverageMarkerId,
	latestReflectionCoverageIndex,
	type Observation,
	observationToSummaryLine,
	observedTokensSinceReflectionCoverage,
	type Reflection,
	rankRelatedReflections,
	rawTokensSinceObservationCoverage,
	realTokensSinceAnchor,
	reflectionToSummaryLine,
} from "../session-ledger/index.js";
import {
	AMNESIA_WORKING_CONTEXT_UPDATED,
	applyWorkingContextEdits,
	buildWorkingContextUpdatedData,
	countRecallsByMemoryId,
	type FoldedWorkingContext,
	foldWorkingContext,
	hasCuratorEditableLines,
	isWorkingContextUpdatedEntry,
	type WorkingContextEdit,
} from "../working-context/index.js";
import { compactionProgress } from "./compaction-trigger.js";
import { isSessionContextActive } from "./session-context.js";

type ResolvedModel = Extract<ResolveResult, { ok: true }>;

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

type StageOutcome = "continue" | "abort";

function sourceEntriesAfter(entries: Entry[], index: number): Entry[] {
	return entries.slice(index + 1).filter(isSourceEntry);
}

function appendEntry(pi: ExtensionAPI, customType: string, data: unknown): void {
	pi.appendEntry(customType, data);
}

/**
 * Real current context tokens from the session (provider-reported usage, the
 * same basis the footer percentage uses). Falls back to undefined when the
 * host pi lacks getContextUsage or the count is unknown (e.g. right after a
 * compaction, before the next valid assistant response).
 */
function realContextTokens(ctx: ConsolidationCtx): number | undefined {
	const usage = typeof ctx.getContextUsage === "function" ? ctx.getContextUsage() : undefined;
	const tokens = usage?.tokens;
	return typeof tokens === "number" && Number.isFinite(tokens) ? tokens : undefined;
}

function stageDue(
	entries: Entry[],
	currentTokens: number | undefined,
	customType: AmnesiaLedgerCustomType,
	rawEstimateFn: (entries: Entry[]) => number,
	threshold: number,
): boolean {
	// The raw estimate counts every source entry this stage has not covered yet,
	// including entries a compaction has already removed from context. When coverage lags behind
	// the latest compaction, the provider delta only measures growth since that
	// compaction and would starve the stage forever (a small window that Pi
	// compacts every few thousand tokens never accumulates a threshold's worth
	// of growth), so a due raw backlog always counts.
	if (rawEstimateFn(entries) >= threshold) return true;
	if (currentTokens !== undefined) {
		const real = realTokensSinceAnchor(entries, customType, currentTokens);
		if (real !== undefined) return real >= threshold;
	}
	// Real delta unmeasurable (no usage baseline, or accounting basis changed) or
	// old pi host without getContextUsage — the raw estimate above already
	// decided, and it cannot over-fire or starve.
	return false;
}

/** Stage progress: the larger of the raw uncovered backlog and the provider-reported growth. */
function stageTokens(
	entries: Entry[],
	customType: AmnesiaLedgerCustomType,
	currentTokens: number | undefined,
	rawEstimateFn: (entries: Entry[]) => number,
): number {
	const raw = rawEstimateFn(entries);
	const real = currentTokens !== undefined ? realTokensSinceAnchor(entries, customType, currentTokens) : undefined;
	return real !== undefined ? Math.max(raw, real) : raw;
}

function anyStageDue(entries: Entry[], runtime: Runtime, currentTokens: number | undefined): boolean {
	return (
		stageDue(
			entries,
			currentTokens,
			AMNESIA_OBSERVATIONS_RECORDED,
			rawTokensSinceObservationCoverage,
			runtime.config.observeAfterTokens,
		) ||
		(runtime.config.reflectAfterTokens > 0 &&
			stageDue(
				entries,
				currentTokens,
				AMNESIA_REFLECTIONS_RECORDED,
				observedTokensSinceReflectionCoverage,
				runtime.config.reflectAfterTokens,
			))
	);
}

function shouldNotifyWorker(runtime: Runtime, ctx: ConsolidationCtx): boolean {
	return runtime.config.showWorkerNotifications && ctx.hasUI;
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

function notifyWorker(runtime: Runtime, ctx: ConsolidationCtx, message: string): void {
	if (shouldNotifyWorker(runtime, ctx)) ctx.ui?.notify(message, "info");
}

function positiveContextWindow(model: unknown): number | undefined {
	const window = (model as { contextWindow?: unknown } | undefined)?.contextWindow;
	return typeof window === "number" && window > 0 ? window : undefined;
}

/**
 * Context window the observer chunk is sized against. The chunk is serialized
 * once and reused verbatim if the run falls back mid-call, so cap it to the
 * smaller of the primary and fallback windows: otherwise a large-context primary
 * plus a small-context fallback would send the fallback an over-context chunk and
 * make the retry fail for a reason the fallback cannot fix. When no fallback is
 * configured this is exactly the primary model's window.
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

export type ModelResolver = {
	resolve: (stage: ConsolidationPhase) => Promise<ResolvedModel | undefined>;
	/** Resolve the configured fallback, caching it for the rest of the pass. */
	resolveFallback: (stage: ConsolidationPhase) => Promise<ResolvedModel | undefined>;
};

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

function workerStopped(ctx: ConsolidationCtx, signal?: AbortSignal): boolean {
	return signal?.aborted === true || ctx.isSessionActive?.() === false;
}

/**
 * Run one worker stage against the resolved primary model, retrying once with the
 * configured fallback model when the call throws. A stage that already resolved
 * through the fallback (resolution-time fallback) is not retried again — its error
 * is final. The last error thrown is what the caller sees, so the existing
 * stream-error classification and failure recording stay intact.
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
		// An aborted run (consolidateWhenIdle yielding to the session) is not a
		// model failure: retrying with the fallback would defeat the abort.
		if (workerStopped(ctx, signal) || resolved.fallbackUsed === true) throw primaryError;
		const fallback = await resolver.resolveFallback(stage);
		if (!fallback || workerStopped(ctx, signal)) throw primaryError;
		notifyFallbackRetry(ctx, stage, fallback, primaryError);
		return await work(fallback);
	}
}

export type ConsolidationTriggerHooks = {
	/**
	 * Called after an idle-mode consolidation run finishes (or is skipped) with
	 * the `agent_settled` extension context that launched it, so work that shares
	 * the settled event (proactive compaction) gets its turn afterwards.
	 */
	afterIdleConsolidation?: (ctx: unknown) => void;
};

function isIdleMode(runtime: Runtime, ctx: ConsolidationCtx): boolean {
	runtime.ensureConfig(ctx.cwd);
	return runtime.config.consolidateWhenIdle === true;
}

function handleAgentStart(pi: ExtensionAPI, runtime: Runtime, ctx: ConsolidationCtx): void {
	if (!isIdleMode(runtime, ctx)) {
		maybeLaunchConsolidation(pi, runtime, ctx);
		return;
	}
	// The session model is about to be called: get memory workers off the
	// shared server. Coverage markers are only appended on success, so an
	// aborted run simply retries after the next settled event.
	if (runtime.abortConsolidation?.()) {
		debugLog("consolidation.aborted", { reason: "agent_start" });
		notifyWorker(runtime, ctx, "Amnesia: memory workers paused while the agent runs (consolidateWhenIdle)");
	}
}

function handleAgentSettled(
	pi: ExtensionAPI,
	runtime: Runtime,
	ctx: ConsolidationCtx,
	hooks: ConsolidationTriggerHooks,
): void {
	if (runtime.sessionClosed || !isIdleMode(runtime, ctx)) return;
	const launched = maybeLaunchConsolidation(pi, runtime, ctx);
	const afterIdleConsolidation = hooks.afterIdleConsolidation;
	if (!afterIdleConsolidation) return;
	if (!launched) {
		afterIdleConsolidation(ctx);
		return;
	}
	const logContext = { enabled: runtime.config.debugLog === true, cwd: ctx.cwd, ...debugSessionMetadata(ctx) };
	void launched
		.finally(() => {
			if (!runtime.sessionClosed && isSessionContextActive(ctx)) afterIdleConsolidation(ctx);
		})
		.catch((error: unknown) => {
			const errorMessage = error instanceof Error ? error.message : String(error);
			withDebugLogContext(logContext, () => debugLog("consolidation.after_idle_error", { errorMessage }));
		});
}

type PendingCurator = { compactionId: string; coverageId: string };

function latestCuratorWorkingContextIndex(entries: readonly Entry[]): number {
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index];
		if (isWorkingContextUpdatedEntry(entry) && entry.data.author === "curator") return index;
	}
	return -1;
}

function isProactiveCompactionDue(runtime: Runtime, ctx: ExtensionContext, entries: Entry[]): boolean {
	if (runtime.compactInFlight || runtime.compactHookInFlight) return true;
	const contextWindow = typeof ctx.model?.contextWindow === "number" ? ctx.model.contextWindow : undefined;
	const threshold = resolveCompactAfterTokens(runtime.config, contextWindow);
	return compactionProgress(runtime, entries) >= threshold;
}

function runWithConsolidationDebugLog(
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

/** Queue the curator after Pi commits a compaction. Run it only while the host is idle and not about to compact. */
function compactionCurator(pi: ExtensionAPI, runtime: Runtime) {
	let pending: PendingCurator | undefined;
	let completedCoverage: string | undefined;
	let chainedPromise: Promise<void> | null = null;

	function scheduleAfterInFlight(ctx: ExtensionContext): void {
		const inFlight = runtime.consolidationPromise;
		if (!inFlight || chainedPromise === inFlight) return;
		chainedPromise = inFlight;
		void inFlight.finally(() => {
			if (chainedPromise === inFlight) chainedPromise = null;
			launch(ctx);
		});
	}

	function launch(ctx: ExtensionContext): void {
		if (!pending || runtime.sessionClosed || !isSessionContextActive(ctx) || !ctx.isIdle?.()) return;
		if (runtime.config.passive || runtime.config.reflectAfterTokens !== 0) return;
		if (runtime.consolidationInFlight) {
			scheduleAfterInFlight(ctx);
			return;
		}
		const entries = ctx.sessionManager.getBranch() as Entry[];
		if (isProactiveCompactionDue(runtime, ctx, entries)) return;
		const work = pending;
		if (!entries.some((entry) => entry.id === work.compactionId)) {
			pending = undefined;
			return;
		}
		pending = undefined;
		const worker = toConsolidationCtx(ctx, runtime);
		void runtime.launchConsolidationTask(worker, () =>
			runWithConsolidationDebugLog(runtime, worker, "curator", async () => {
				const result = await runGuardedStage(runtime, worker, "curator", () =>
					runCuratorStage(pi, runtime, worker, makeModelResolver(runtime, worker), work.coverageId),
				);
				if (wasAborted(runtime, worker)) {
					if (!runtime.sessionClosed && isSessionContextActive(ctx)) pending ??= work;
					return;
				}
				if (result.ok && result.value === "continue") completedCoverage = work.coverageId;
			}),
		);
	}

	function afterCompaction(event: SessionCompactEvent, ctx: ExtensionContext): void {
		if (runtime.sessionClosed || !isSessionContextActive(ctx)) return;
		runtime.ensureConfig(ctx.cwd);
		if (runtime.config.passive || runtime.config.reflectAfterTokens !== 0) return;
		const entries = ctx.sessionManager.getBranch() as Entry[];
		const reflectionIndex = latestReflectionCoverageIndex(entries);
		if (reflectionIndex < 0) return;
		// Skip when the ledger already has a curator write after the latest reflection (e.g. after pi --resume).
		if (latestCuratorWorkingContextIndex(entries) > reflectionIndex) return;
		const coverageId = entries[reflectionIndex]?.id;
		if (!coverageId || coverageId === completedCoverage) return;
		pending = { compactionId: event.compactionEntry.id, coverageId };
		launch(ctx);
		// Pi 1.8 emits `session_compact` before clearing its compacting flag (`isIdle()` becomes true on the next turn of the event loop).
		if (pending && !event.willRetry && !ctx.isIdle?.()) {
			setTimeout(() => launch(ctx), 0);
		}
	}

	return { afterCompaction, launch };
}

export function registerConsolidationTrigger(
	pi: ExtensionAPI,
	runtime: Runtime,
	hooks: ConsolidationTriggerHooks = {},
): void {
	const curator = compactionCurator(pi, runtime);
	pi.on("session_compact", curator.afterCompaction);
	pi.on("agent_start", (_event: unknown, ctx: ConsolidationCtx) => {
		if (
			runtime.consolidationPhase === "curator" &&
			runtime.config.reflectAfterTokens === 0 &&
			runtime.abortConsolidation?.()
		) {
			debugLog("consolidation.aborted", { reason: "agent_start" });
		}
		handleAgentStart(pi, runtime, ctx);
	});
	pi.on("turn_end", (_event: unknown, ctx: ConsolidationCtx) => {
		if (!isIdleMode(runtime, ctx)) maybeLaunchConsolidation(pi, runtime, ctx);
	});
	pi.on("agent_settled", (_event, ctx) => {
		handleAgentSettled(pi, runtime, ctx, hooks);
		curator.launch(ctx);
	});
	pi.on("session_shutdown", () => {
		runtime.sessionClosed = true;
		runtime.abortConsolidation();
	});
}

function debugSessionMetadata(ctx: ConsolidationCtx): { sessionId?: string; sessionFile?: string } {
	try {
		return {
			sessionId: ctx.sessionManager.getSessionId?.(),
			sessionFile: ctx.sessionManager.getSessionFile?.(),
		};
	} catch {
		return {};
	}
}

/** Launch a consolidation run when any stage is due. Returns its promise, or undefined when nothing launched. */
function maybeLaunchConsolidation(
	pi: ExtensionAPI,
	runtime: Runtime,
	ctx: ConsolidationCtx,
): Promise<void> | undefined {
	if (runtime.sessionClosed) return undefined;
	runtime.ensureConfig(ctx.cwd);
	if (runtime.config.passive === true) return undefined;
	if (runtime.consolidationInFlight) return undefined;

	const entries = ctx.sessionManager.getBranch() as Entry[];
	if (!anyStageDue(entries, runtime, realContextTokens(ctx))) return undefined;

	const consolidationCtx: ConsolidationCtx = {
		cwd: ctx.cwd,
		hasUI: ctx.hasUI,
		ui: ctx.ui,
		model: ctx.model,
		modelRegistry: ctx.modelRegistry,
		getContextUsage: ctx.getContextUsage,
		isSessionActive: () => !runtime.sessionClosed && isSessionContextActive(ctx),
		sessionManager: ctx.sessionManager,
	};

	return runtime.launchConsolidationTask(ctx, () =>
		runWithConsolidationDebugLog(runtime, consolidationCtx, "consolidation", async () => {
			await runConsolidationPipeline(pi, runtime, consolidationCtx);
		}),
	);
}

function consolidationSignal(runtime: Runtime): AbortSignal | undefined {
	return runtime.consolidationAbortController?.signal;
}

function wasAborted(runtime: Runtime, ctx: ConsolidationCtx): boolean {
	return workerStopped(ctx, consolidationSignal(runtime));
}

async function runGuardedStage<T>(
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

export async function runConsolidationPipeline(
	pi: ExtensionAPI,
	runtime: Runtime,
	ctx: ConsolidationCtx,
): Promise<void> {
	const resolver = makeModelResolver(runtime, ctx);

	const observer = await runGuardedStage(runtime, ctx, "observer", () => runObserverStage(pi, runtime, ctx, resolver));
	if (!observer.ok || observer.value === "abort" || runtime.config.reflectAfterTokens === 0) return;

	const reflector = await runGuardedStage(runtime, ctx, "reflector", () =>
		runReflectorStage(pi, runtime, ctx, resolver),
	);
	if (!reflector.ok || !reflector.value) return;

	const coversUpToId = reflector.value;
	await runGuardedStage(runtime, ctx, "curator", () => runCuratorStage(pi, runtime, ctx, resolver, coversUpToId));
}

async function resolveStageModel(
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

function shouldBackoffObserverEmpty(
	runtime: Runtime,
	sessionIdentity: string | undefined,
	coverageId: string | undefined,
	tokens: number,
): boolean {
	// Deliberate-empty backoff (#23): an intentional "nothing to record" verdict
	// must not re-fire the observer every turn over the same span. Retry only
	// after another observeAfterTokens worth of new source tokens arrives, and
	// drop the backoff as soon as coverage advances.
	const backoff = runtime.observerEmptyBackoff;
	if (!backoff) return false;
	const resumeAtTokens = backoff.tokensAtEmpty + runtime.config.observeAfterTokens;
	if (sessionIdentity !== backoff.sessionIdentity || coverageId !== backoff.coverageId || tokens >= resumeAtTokens) {
		runtime.observerEmptyBackoff = undefined;
		return false;
	}
	debugLog("observer.empty_backoff", { tokens, resumeAtTokens });
	return true;
}

type PreparedObserverChunk = {
	chunk: string;
	sourceEntryIds: string[];
	chunkTokens: number;
	coversUpToId: string;
	priorReflections: string[];
	priorObservations: string[];
	omittedReflections: number;
	omittedObservations: number;
};

function prepareObserverChunk(
	runtime: Runtime,
	entries: Entry[],
	contextWindow: number | undefined,
	tokens: number,
): PreparedObserverChunk | undefined {
	const lastCoverageIdx = latestCoverageIndex(entries, AMNESIA_OBSERVATIONS_RECORDED);
	const backlogEntries = sourceEntriesAfter(entries, lastCoverageIdx);
	// Budget the text that is actually sent to the observer, including source
	// labels and rendered message content. Complete entries are kept intact.
	// Only a first entry that cannot fit by itself is represented by a clearly
	// marked head/tail excerpt; the original ledger entry remains untouched.
	const maxChunkTokens = resolveObserverChunkMaxTokens(runtime.config, contextWindow);
	const {
		text: chunk,
		sourceEntryIds,
		estimatedTokens: chunkTokens,
		truncatedSourceEntryIds,
	} = serializeSourceAddressedBranchEntries(backlogEntries, { maxTokens: maxChunkTokens });
	const coversUpToId = sourceEntryIds.at(-1);
	if (!chunk.trim() || !coversUpToId) return undefined;

	if (sourceEntryIds.length < backlogEntries.length || truncatedSourceEntryIds.length > 0) {
		debugLog("observer.chunk_capped", {
			maxChunkTokens,
			backlogEntries: backlogEntries.length,
			backlogTokens: tokens,
			chunkEntries: sourceEntryIds.length,
			chunkTokens,
			truncatedSourceEntryIds,
		});
	}

	const fullMemory = fullProjection(entries);
	const memory = boundWorkerMemory(
		fullMemory.reflections,
		fullMemory.observations,
		resolveWorkerMemoryMaxTokens(runtime.config, contextWindow),
	);
	return {
		chunk,
		sourceEntryIds,
		chunkTokens,
		coversUpToId,
		priorReflections: memory.reflections.map(reflectionToSummaryLine),
		priorObservations: memory.observations.map(observationToSummaryLine),
		omittedReflections: memory.omittedReflections,
		omittedObservations: memory.omittedObservations,
	};
}

function persistPartialObserverBatch(
	pi: ExtensionAPI,
	runtime: Runtime,
	error: ObserverStreamError,
	chunkCoversUpToId: string,
): void {
	if (!error.partial) return;
	const partialData = buildObservationsRecordedData(error.partial.observations, error.partial.coversUpToId);
	if (!partialData) return;
	debugLog("observer.partial", {
		count: error.partial.observations.length,
		coversUpToId: error.partial.coversUpToId,
		chunkCoversUpToId,
	});
	appendEntry(pi, AMNESIA_OBSERVATIONS_RECORDED, partialData);
	runtime.observerEmptyBackoff = undefined;
}

function handleObserverError(options: {
	pi: ExtensionAPI;
	runtime: Runtime;
	ctx: ConsolidationCtx;
	error: unknown;
	coversUpToId: string;
}): StageOutcome {
	const { pi, runtime, ctx, error, coversUpToId } = options;
	if (wasAborted(runtime, ctx)) {
		debugLog("observer.aborted", { coversUpToId });
		return "abort";
	}
	if (error instanceof ObserverStreamError) {
		// API/stream failure is not a clean empty (#32): surface it as a real
		// failure instead of the "no observations" path. Coverage stays put,
		// except for a partial run: its recorded batch is kept, but the marker
		// only claims entries up to the last one a recorded observation cites.
		persistPartialObserverBatch(pi, runtime, error, coversUpToId);
		runtime.recordConsolidationStageError(ctx, "observer", error);
		return "abort";
	}
	throw error;
}

function recordObserverOutcome(options: {
	pi: ExtensionAPI;
	runtime: Runtime;
	ctx: ConsolidationCtx;
	observations: Observation[] | undefined;
	coversUpToId: string;
	sessionIdentity: string | undefined;
	coverageId: string | undefined;
	tokens: number;
}): StageOutcome {
	const { pi, runtime, ctx, observations, coversUpToId, sessionIdentity, coverageId, tokens } = options;
	if (!observations || observations.length === 0) {
		// Deliberate empty: routine info, not a warning, and back off re-fires
		// over the same span (#23).
		debugLog("observer.empty", { coversUpToId });
		runtime.observerEmptyBackoff = { sessionIdentity, coverageId, tokensAtEmpty: tokens };
		notifyWorker(
			runtime,
			ctx,
			"Amnesia: observer found nothing new in this chunk (coverage unchanged; will retry later)",
		);
		return "continue";
	}
	runtime.observerEmptyBackoff = undefined;

	const data = buildObservationsRecordedData(observations, coversUpToId);
	if (!data) return "continue";
	debugLog("observer.records", {
		count: observations.length,
		observationTokens: observations.reduce((sum, observation) => sum + observation.tokenCount, 0),
		coversUpToId,
	});
	appendEntry(pi, AMNESIA_OBSERVATIONS_RECORDED, data);
	debugLog("observer.appended", { count: observations.length, coversUpToId });
	notifyWorker(
		runtime,
		ctx,
		`Amnesia: ${observations.length} observation${observations.length === 1 ? "" : "s"} recorded`,
	);
	return "continue";
}

async function runObserverStage(
	pi: ExtensionAPI,
	runtime: Runtime,
	ctx: ConsolidationCtx,
	resolver: ModelResolver,
): Promise<StageOutcome> {
	const entries = ctx.sessionManager.getBranch() as Entry[];
	const tokens = stageTokens(
		entries,
		AMNESIA_OBSERVATIONS_RECORDED,
		realContextTokens(ctx),
		rawTokensSinceObservationCoverage,
	);
	if (tokens < runtime.config.observeAfterTokens) return "continue";

	const sessionMetadata = debugSessionMetadata(ctx);
	const sessionIdentity = sessionMetadata.sessionId ?? sessionMetadata.sessionFile;
	const coverageId = latestCoverageMarkerId(entries, AMNESIA_OBSERVATIONS_RECORDED);
	if (shouldBackoffObserverEmpty(runtime, sessionIdentity, coverageId, tokens)) return "continue";

	// Resolve the model before building the chunk: the default chunk cap
	// derives from the resolved model's context window.
	const resolved = await resolveStageModel(runtime, ctx, resolver, "observer");
	if (!resolved) return "abort";

	const prepared = prepareObserverChunk(runtime, entries, observerChunkContextWindow(runtime, ctx, resolved), tokens);
	if (!prepared) return "continue";
	const {
		chunk,
		sourceEntryIds,
		chunkTokens,
		coversUpToId,
		priorReflections,
		priorObservations,
		omittedReflections,
		omittedObservations,
	} = prepared;

	notifyWorker(runtime, ctx, `Amnesia: observer running on ~${chunkTokens.toLocaleString()}-token chunk`);
	debugLog("observer.start", {
		tokens,
		chunkTokens,
		coversUpToId,
		sourceEntryIds,
		sourceEntryCount: sourceEntryIds.length,
		priorReflections: priorReflections.length,
		priorObservations: priorObservations.length,
		omittedReflections,
		omittedObservations,
	});

	let observations: Observation[] | undefined;
	try {
		observations = await runStageWithFallback(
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
					allowedSourceEntryIds: sourceEntryIds,
					maxTurns: runtime.config.agentMaxTurns,
					maxOutputTokens: runtime.config.agentMaxTokens,
					signal: consolidationSignal(runtime),
					thinkingLevel: workerThinkingLevel(runtime, worker),
					modelRegistry: ctx.modelRegistry as StreamableModelRegistry,
				}),
			consolidationSignal(runtime),
		);
	} catch (error) {
		return handleObserverError({ pi, runtime, ctx, error, coversUpToId });
	}
	if (wasAborted(runtime, ctx)) {
		debugLog("observer.aborted", { coversUpToId });
		return "abort";
	}
	return recordObserverOutcome({
		pi,
		runtime,
		ctx,
		observations,
		coversUpToId,
		sessionIdentity,
		coverageId,
		tokens,
	});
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

export function persistReflectorResult(
	pi: ExtensionAPI,
	result: ReflectorResult | undefined,
	coversUpToId: string,
): { recordedReflections: Reflection[]; supersededCount: number; coversUpToId?: string } {
	if (!result) return { recordedReflections: [], supersededCount: 0 };
	const recordedData = buildReflectionsRecordedData(result.reflections, coversUpToId);
	if (recordedData) appendEntry(pi, AMNESIA_REFLECTIONS_RECORDED, recordedData);
	const supersededData = buildReflectionsSupersededData(result.supersessions, coversUpToId);
	if (supersededData) appendEntry(pi, AMNESIA_REFLECTIONS_SUPERSEDED, supersededData);
	const recordedReflections = recordedData ? recordedData.reflections : [];
	const supersededCount = supersededData ? supersededData.supersessions.length : 0;
	if (recordedReflections.length === 0 && supersededCount === 0) {
		return { recordedReflections, supersededCount };
	}
	return { recordedReflections, supersededCount, coversUpToId };
}

export function selectReflectorMemory(
	runtime: Runtime,
	folded: ReturnType<typeof foldLedger>,
	contextWindow: number | undefined,
	includePruningCandidates = false,
) {
	const cited = reflectionSupportCounts(folded.activeReflections);
	const unreflected = folded.activeObservations.filter((observation) => !cited.has(observation.id));
	const related = rankRelatedReflections(
		folded.activeReflections,
		unreflected.length > 0 ? unreflected : folded.activeObservations,
	);
	const priorityReflectionIds = related.map((reflection) => reflection.id);
	return boundWorkerMemory(
		folded.activeReflections,
		folded.activeObservations,
		resolveWorkerMemoryMaxTokens(runtime.config, contextWindow),
		{ priorityReflectionIds, pruningCandidateIds: includePruningCandidates ? new Set(cited.keys()) : undefined },
	);
}

function invokeReflectorWorker(
	runtime: Runtime,
	ctx: ConsolidationCtx,
	resolved: ResolvedModel,
	resolver: ModelResolver,
	folded: ReturnType<typeof foldLedger>,
	maxObservationDrops: number | undefined,
	signal: AbortSignal | undefined = consolidationSignal(runtime),
): Promise<ReflectorResult | undefined> {
	return runStageWithFallback(
		ctx,
		"reflector",
		resolved,
		resolver,
		(worker) => {
			const reflectorMemory = selectReflectorMemory(
				runtime,
				folded,
				(worker.model as { contextWindow?: number }).contextWindow,
				(maxObservationDrops ?? 0) > 0,
			);
			return runReflector({
				model: worker.model as Model<Api>,
				apiKey: worker.apiKey,
				headers: worker.headers,
				env: worker.env,
				reflections: reflectorMemory.reflections,
				observations: reflectorMemory.observations,
				...(maxObservationDrops !== undefined ? { maxObservationDrops } : {}),
				maxTurns: runtime.config.agentMaxTurns,
				maxOutputTokens: runtime.config.agentMaxTokens,
				signal,
				thinkingLevel: workerThinkingLevel(runtime, worker),
				modelRegistry: ctx.modelRegistry as StreamableModelRegistry,
			});
		},
		signal,
	);
}

function persistReflectorDrops(
	pi: ExtensionAPI,
	entries: Entry[],
	proposedIds: readonly string[],
	coversUpToId: string,
	targetTokens: number,
	maxProposedDrops: number,
): void {
	const ledger = foldLedger(entries);
	const projection = fullProjection(entries, coversUpToId);
	// A compaction through the drop's coverage marker must see the same
	// covering reflection record that is still active at the branch tip.
	const activeReflections = new Set(ledger.activeReflections);
	const eligibleReflections = projection.reflections.filter((reflection) => activeReflections.has(reflection));
	const eligibleObservations = projection.observations.filter(
		(observation) => !ledger.droppedObservationIds.has(observation.id),
	);
	const { maxDropsAllowed } = observationPoolMetrics(ledger.activeObservations, targetTokens);
	const droppedIds = selectDropCandidates(
		proposedIds,
		eligibleObservations,
		Math.min(maxDropsAllowed, maxProposedDrops),
		eligibleReflections,
	);
	const data = buildObservationsDroppedData(droppedIds, coversUpToId);
	if (data) appendEntry(pi, AMNESIA_OBSERVATIONS_DROPPED, data);
	debugLog("reflector.drops", {
		proposedCount: proposedIds.length,
		appendedCount: droppedIds.length,
		coversUpToId,
	});
}

export type PersistedReflectionOutcome = {
	recordedReflections: Reflection[];
	supersededCount: number;
	coversUpToId?: string;
};

/** Shared reflector execution + tip-checked persistence for background and pre-compaction passes. */
export async function runAndPersistReflector(options: {
	pi: ExtensionAPI;
	runtime: Runtime;
	ctx: ConsolidationCtx;
	resolved: ResolvedModel;
	resolver: ModelResolver;
	entries: Entry[];
	observationCoverageId: string;
	allowDrops: boolean;
	signal?: AbortSignal;
}): Promise<PersistedReflectionOutcome | undefined> {
	const { pi, runtime, ctx, resolved, resolver, entries, observationCoverageId, allowDrops, signal } = options;
	const folded = foldLedger(entries);
	const targetTokens = runtime.config.observationsPoolTargetTokens;
	const maxDropsAllowed = allowDrops
		? observationPoolMetrics(folded.activeObservations, targetTokens).maxDropsAllowed
		: undefined;
	const originalTipId = entries.at(-1)?.id;
	const result = await invokeReflectorWorker(runtime, ctx, resolved, resolver, folded, maxDropsAllowed, signal);
	if (workerStopped(ctx, signal)) return undefined;
	if (!result) return { recordedReflections: [], supersededCount: 0 };

	const latestEntries = (ctx.sessionManager?.getBranch?.() as Entry[] | undefined) ?? entries;
	if (!latestEntries.some((entry) => entry.id === originalTipId)) {
		debugLog("reflector.branch_changed", { originalTipId });
		return { recordedReflections: [], supersededCount: 0 };
	}

	const persisted = persistReflectorResult(pi, result, observationCoverageId);
	const proposedIds = result.proposedObservationDropIds;
	if (maxDropsAllowed && persisted.recordedReflections.length > 0 && proposedIds?.length) {
		persistReflectorDrops(
			pi,
			(ctx.sessionManager?.getBranch?.() as Entry[] | undefined) ?? latestEntries,
			proposedIds,
			observationCoverageId,
			targetTokens,
			maxDropsAllowed,
		);
	}
	return persisted;
}

async function runReflectorStage(
	pi: ExtensionAPI,
	runtime: Runtime,
	ctx: ConsolidationCtx,
	resolver: ModelResolver,
): Promise<string | undefined> {
	const entries = ctx.sessionManager.getBranch() as Entry[];
	const reflectionTokens = stageTokens(
		entries,
		AMNESIA_REFLECTIONS_RECORDED,
		realContextTokens(ctx),
		observedTokensSinceReflectionCoverage,
	);
	if (reflectionTokens < runtime.config.reflectAfterTokens) return undefined;

	const observationCoverageId = latestCoverageMarkerId(entries, AMNESIA_OBSERVATIONS_RECORDED);
	if (!observationCoverageId) return undefined;

	notifyWorker(runtime, ctx, `Amnesia: reflector running (~${reflectionTokens.toLocaleString()} tokens)`);
	const resolved = await resolveStageModel(runtime, ctx, resolver, "reflector");
	if (!resolved) return undefined;

	const persisted = await runAndPersistReflector({
		pi,
		runtime,
		ctx,
		resolved,
		resolver,
		entries,
		observationCoverageId,
		allowDrops: true,
		signal: consolidationSignal(runtime),
	});
	if (!persisted) {
		debugLog("reflector.aborted", {});
		return undefined;
	}
	return persisted.coversUpToId;
}

type PreparedCuratorRun = {
	workingContext: FoldedWorkingContext;
	activeReflections: Reflection[];
	recallCounts: Map<string, number>;
};

function prepareCuratorRun(ctx: ConsolidationCtx): PreparedCuratorRun | undefined {
	const entries = ctx.sessionManager.getBranch() as Entry[];
	const folded = foldLedger(entries);
	const workingContext = foldWorkingContext(entries);
	if (folded.activeReflections.length === 0 && !hasCuratorEditableLines(workingContext)) {
		return undefined;
	}
	return {
		workingContext,
		activeReflections: folded.activeReflections,
		recallCounts: countRecallsByMemoryId(entries),
	};
}

function invokeCuratorWorker(
	runtime: Runtime,
	ctx: ConsolidationCtx,
	resolved: ResolvedModel,
	resolver: ModelResolver,
	workingContext: FoldedWorkingContext,
	activeReflections: Reflection[],
	recallCounts: ReadonlyMap<string, number>,
): Promise<WorkingContextEdit[] | undefined> {
	return runStageWithFallback(
		ctx,
		"curator",
		resolved,
		resolver,
		(worker) => {
			const bounded = boundWorkerMemory(
				activeReflections,
				[],
				resolveWorkerMemoryMaxTokens(runtime.config, (worker.model as { contextWindow?: number }).contextWindow),
			);
			return runCurator({
				model: worker.model as Model<Api>,
				apiKey: worker.apiKey,
				headers: worker.headers,
				env: worker.env,
				workingContext,
				activeReflections: bounded.reflections,
				recallCounts,
				maxTurns: runtime.config.agentMaxTurns,
				maxOutputTokens: runtime.config.agentMaxTokens,
				signal: consolidationSignal(runtime),
				thinkingLevel: workerThinkingLevel(runtime, worker),
				modelRegistry: ctx.modelRegistry as StreamableModelRegistry,
			});
		},
		consolidationSignal(runtime),
	);
}

/**
 * Re-validate curator edits against the latest branch state right before
 * appending so concurrent main-model `working_context` edits always win (D-28)
 * and a `/tree` branch switch mid-run never leaks edits onto another branch.
 */
export function persistCuratorEdits(
	pi: ExtensionAPI,
	latestEntries: readonly Entry[],
	edits: readonly WorkingContextEdit[] | undefined,
	coversUpToId: string,
): WorkingContextEdit[] {
	if (!edits || edits.length === 0) return [];
	if (!latestEntries.some((entry) => entry.id === coversUpToId)) {
		debugLog("curator.branch_changed", { coversUpToId, droppedCount: edits.length });
		return [];
	}
	const latestWorkingContext = foldWorkingContext(latestEntries);
	const revalidated = applyWorkingContextEdits({
		state: latestWorkingContext,
		edits,
		author: "curator",
	});
	const data = buildWorkingContextUpdatedData({
		author: "curator",
		edits: revalidated.accepted,
		coversUpToId,
	});
	debugLog("curator.append", {
		proposedCount: edits.length,
		acceptedCount: revalidated.accepted.length,
		rejectedCount: revalidated.rejected.length,
		coversUpToId,
		appended: data !== undefined,
	});
	if (data) appendEntry(pi, AMNESIA_WORKING_CONTEXT_UPDATED, data);
	return revalidated.accepted;
}

async function runCuratorStage(
	pi: ExtensionAPI,
	runtime: Runtime,
	ctx: ConsolidationCtx,
	resolver: ModelResolver,
	coversUpToId: string,
): Promise<StageOutcome> {
	const prepared = prepareCuratorRun(ctx);
	if (!prepared) return "continue";

	notifyWorker(runtime, ctx, "Amnesia: curator updating working context");
	const resolved = await resolveStageModel(runtime, ctx, resolver, "curator");
	if (!resolved) return "abort";

	const edits = await invokeCuratorWorker(
		runtime,
		ctx,
		resolved,
		resolver,
		prepared.workingContext,
		prepared.activeReflections,
		prepared.recallCounts,
	);
	if (wasAborted(runtime, ctx)) {
		debugLog("curator.aborted", {});
		return "abort";
	}
	const persisted = persistCuratorEdits(pi, ctx.sessionManager.getBranch() as Entry[], edits, coversUpToId);
	if (persisted.length > 0) {
		notifyWorker(
			runtime,
			ctx,
			`Amnesia: curator applied ${persisted.length} working-context ${persisted.length === 1 ? "edit" : "edits"}`,
		);
	}
	return "continue";
}
