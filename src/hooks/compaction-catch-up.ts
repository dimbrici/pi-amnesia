import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { ObserverStreamError, runObserver } from "../agents/observer/agent.js";
import type { StreamableModelRegistry } from "../agents/worker-stream.js";
import { resolveObserverChunkMaxTokens, resolveWorkerMemoryMaxTokens } from "../config.js";
import { debugLog } from "../debug-log.js";
import type { ResolveResult, Runtime } from "../runtime.js";
import { serializeSourceAddressedBranchEntries } from "../serialize.js";
import {
	boundWorkerMemory,
	buildObservationsRecordedData,
	type Entry,
	fullProjection,
	isSourceEntry,
	latestCoverageIndex,
	type Observation,
	OM_OBSERVATIONS_RECORDED,
	observationToSummaryLine,
	reflectionToSummaryLine,
	type UnobservedSourceSpan,
} from "../session-ledger/index.js";
import {
	type ConsolidationCtx,
	type ModelResolver,
	makeModelResolver,
	observerChunkContextWindow,
	runStageWithFallback,
	workerThinkingLevel,
} from "./consolidation-trigger.js";

type ResolvedModel = Extract<ResolveResult, { ok: true }>;

export type CatchUpResult = {
	/** Observer chunks that recorded observations. */
	chunksRecorded: number;
	/** Why catch-up stopped before covering the whole gap, if it did. */
	stoppedBecause?: "max_chunks" | "empty" | "error" | "model_unavailable" | "aborted";
};

export type CatchUpArgs = {
	pi: ExtensionAPI;
	runtime: Runtime;
	ctx: ExtensionContext;
	entries: Entry[];
	gap: UnobservedSourceSpan;
	maxChunks: number;
	signal?: AbortSignal;
};

function toConsolidationCtx(ctx: ExtensionContext): ConsolidationCtx {
	return {
		cwd: ctx.cwd,
		hasUI: ctx.hasUI,
		ui: ctx.ui,
		model: ctx.model,
		modelRegistry: ctx.modelRegistry,
		getContextUsage: ctx.getContextUsage,
		sessionManager: ctx.sessionManager as ConsolidationCtx["sessionManager"],
	};
}

function notifyCatchUpChunk(options: {
	runtime: Runtime;
	ctx: ExtensionContext;
	count: number;
	estimatedTokens: number;
}): void {
	const { runtime, ctx, count, estimatedTokens } = options;
	if (!runtime.config.showWorkerNotifications || !ctx.hasUI) return;
	ctx.ui.notify(
		`Observational memory: observing ${count} unobserved source entr${count === 1 ? "y" : "ies"} (~${estimatedTokens.toLocaleString()} tokens) before compacting`,
		"info",
	);
}

function persistPartialCatchUp(pi: ExtensionAPI, error: unknown, chunkIndex: number): boolean {
	if (!(error instanceof ObserverStreamError) || !error.partial) return false;
	// Keep the batch the failed run did record, but claim coverage only up to
	// the last entry a recorded observation cites; the rest is re-read.
	const partialData = buildObservationsRecordedData(error.partial.observations, error.partial.coversUpToId);
	if (!partialData) return false;
	pi.appendEntry(OM_OBSERVATIONS_RECORDED, partialData);
	debugLog("compaction.catch_up.partial", {
		chunkIndex,
		count: error.partial.observations.length,
		coversUpToId: error.partial.coversUpToId,
	});
	return true;
}

type CatchUpChunkOutcome =
	| { kind: "recorded"; coversUpToId: string }
	| { kind: "empty" | "aborted" }
	| { kind: "error"; recordedPartial: boolean };

function handleCatchUpError(options: {
	pi: ExtensionAPI;
	ctx: ExtensionContext;
	error: unknown;
	chunkIndex: number;
	signal?: AbortSignal;
}): CatchUpChunkOutcome {
	const { pi, ctx, error, chunkIndex, signal } = options;
	if (signal?.aborted) return { kind: "aborted" };
	const recordedPartial = persistPartialCatchUp(pi, error, chunkIndex);
	const errorMessage = error instanceof Error ? error.message : String(error);
	debugLog("compaction.catch_up.error", { chunkIndex, errorMessage });
	if (ctx.hasUI) ctx.ui.notify(`Observational memory: catch-up observer failed: ${errorMessage}`, "warning");
	return { kind: "error", recordedPartial };
}

async function runCatchUpChunk(options: {
	loop: CatchUpLoopContext;
	prepared: PreparedCatchUpChunk;
	branch: Entry[];
	chunkIndex: number;
}): Promise<CatchUpChunkOutcome> {
	const { loop, prepared, branch, chunkIndex } = options;
	const { pi, runtime, ctx, workerCtx, resolved, resolver, contextWindow, signal } = loop;
	const { chunk, sourceEntryIds, coversUpToId, estimatedTokens } = prepared;
	const fullMemory = fullProjection(branch);
	const memory = boundWorkerMemory(
		fullMemory.reflections,
		fullMemory.observations,
		resolveWorkerMemoryMaxTokens(runtime.config, contextWindow),
	);
	notifyCatchUpChunk({ runtime, ctx, count: sourceEntryIds.length, estimatedTokens });
	debugLog("compaction.catch_up.chunk", {
		chunkIndex,
		sourceEntryCount: sourceEntryIds.length,
		estimatedTokens,
		coversUpToId,
	});

	let observations: Observation[];
	try {
		observations =
			(await runStageWithFallback(
				workerCtx,
				"observer",
				resolved,
				resolver,
				(worker) =>
					runObserver({
						model: worker.model as Parameters<typeof runObserver>[0]["model"],
						apiKey: worker.apiKey,
						headers: worker.headers,
						env: worker.env,
						priorReflections: memory.reflections.map(reflectionToSummaryLine),
						priorObservations: memory.observations.map(observationToSummaryLine),
						chunk,
						allowedSourceEntryIds: sourceEntryIds,
						signal,
						maxTurns: runtime.config.agentMaxTurns,
						maxOutputTokens: runtime.config.agentMaxTokens,
						thinkingLevel: workerThinkingLevel(runtime, worker),
						modelRegistry: ctx.modelRegistry as StreamableModelRegistry,
					}),
				signal,
			)) ?? [];
	} catch (error) {
		return handleCatchUpError({ pi, ctx, error, chunkIndex, signal });
	}

	const data = buildObservationsRecordedData(observations, coversUpToId);
	if (!data) {
		debugLog("compaction.catch_up.empty", { chunkIndex, coversUpToId });
		return { kind: "empty" };
	}

	pi.appendEntry(OM_OBSERVATIONS_RECORDED, data);
	debugLog("compaction.catch_up.recorded", { chunkIndex, count: observations.length, coversUpToId });
	return { kind: "recorded", coversUpToId };
}

type PreparedCatchUpChunk = {
	chunk: string;
	sourceEntryIds: string[];
	coversUpToId: string;
	estimatedTokens: number;
};

function nextCatchUpChunk(remaining: Entry[], maxChunkTokens: number): PreparedCatchUpChunk | undefined {
	const {
		text: chunk,
		sourceEntryIds,
		estimatedTokens,
	} = serializeSourceAddressedBranchEntries(remaining, {
		maxTokens: maxChunkTokens,
	});
	const coversUpToId = sourceEntryIds.at(-1);
	if (!chunk.trim() || !coversUpToId) return undefined;
	return { chunk, sourceEntryIds, coversUpToId, estimatedTokens };
}

function remainingAfterCoverage(entries: Entry[], remaining: Entry[], coversUpToId: string): Entry[] {
	// Coverage is positional: everything at or before the marker counts as
	// covered, including entries the serializer skipped for lack of
	// renderable content (e.g. an aborted assistant message).
	const coveredIndex = entries.findIndex((entry) => entry.id === coversUpToId);
	return remaining.filter((entry) => entries.indexOf(entry) > coveredIndex);
}

function finishNonRecordedOutcome(
	result: CatchUpResult,
	outcome: Exclude<CatchUpChunkOutcome, { kind: "recorded" }>,
): CatchUpResult {
	const chunksRecorded =
		outcome.kind === "error" && outcome.recordedPartial ? result.chunksRecorded + 1 : result.chunksRecorded;
	return { chunksRecorded, stoppedBecause: outcome.kind };
}

type CatchUpLoopContext = {
	pi: ExtensionAPI;
	runtime: Runtime;
	ctx: ExtensionContext;
	workerCtx: ConsolidationCtx;
	resolved: ResolvedModel;
	resolver: ModelResolver;
	entries: Entry[];
	contextWindow: number | undefined;
	maxChunkTokens: number;
	maxChunks: number;
	signal?: AbortSignal;
};

function refreshBranch(ctx: ExtensionContext, fallback: Entry[]): Entry[] {
	return (ctx.sessionManager?.getBranch?.() as Entry[] | undefined) ?? fallback;
}

async function runCatchUpChunks(loop: CatchUpLoopContext, initialRemaining: Entry[]): Promise<CatchUpResult> {
	const result: CatchUpResult = { chunksRecorded: 0 };
	let remaining = initialRemaining;
	let branch = loop.entries;

	for (let chunkIndex = 0; chunkIndex < loop.maxChunks && remaining.length > 0; chunkIndex++) {
		if (loop.signal?.aborted) return { ...result, stoppedBecause: "aborted" };
		const prepared = nextCatchUpChunk(remaining, loop.maxChunkTokens);
		if (!prepared) break;

		const outcome = await runCatchUpChunk({ loop, prepared, branch, chunkIndex });
		if (outcome.kind !== "recorded") return finishNonRecordedOutcome(result, outcome);

		result.chunksRecorded++;
		remaining = remainingAfterCoverage(loop.entries, remaining, outcome.coversUpToId);
		branch = refreshBranch(loop.ctx, branch);
	}

	if (remaining.length > 0) result.stoppedBecause = "max_chunks";
	return result;
}

/**
 * Observe the unobserved source entries before Pi's proposed cut, one observer
 * chunk at a time, appending coverage as it goes. Runs inside
 * `session_before_compact`, where Pi waits for the hook and no session request
 * is in flight, so the memory model call does not compete with the session.
 * Each recorded chunk advances the observation frontier; the caller re-resolves
 * the cut afterwards. A chunk that yields no observations, fails, or hits the
 * chunk cap stops the catch-up and the remaining gap is handled as before
 * (retained or delegated). Nothing is ever appended for a failed chunk.
 */
export async function catchUpObserver(args: CatchUpArgs): Promise<CatchUpResult> {
	const { pi, runtime, ctx, entries, gap, maxChunks, signal } = args;
	if (maxChunks <= 0) return { chunksRecorded: 0 };

	// Same model resolution, fallback retry, worker headers and thinking level
	// as the background observer stage.
	const workerCtx = toConsolidationCtx(ctx);
	const resolver = makeModelResolver(runtime, workerCtx);
	const resolved = await resolver.resolve("observer");
	if (!resolved) {
		debugLog("compaction.catch_up.model_unavailable", {});
		return { chunksRecorded: 0, stoppedBecause: "model_unavailable" };
	}

	const contextWindow = observerChunkContextWindow(runtime, workerCtx, resolved);
	const maxChunkTokens = resolveObserverChunkMaxTokens(runtime.config, contextWindow);
	// Start at the global observation frontier, not at the gap (which begins
	// at the retained-range start). A coverage marker claims everything before
	// it, so starting later would mark unread source between the frontier and
	// the range start as observed and the background observer would never
	// revisit it.
	const frontierIndex = latestCoverageIndex(entries, OM_OBSERVATIONS_RECORDED);
	const initialRemaining = entries.slice(frontierIndex + 1, gap.lastIndex + 1).filter(isSourceEntry);

	return runCatchUpChunks(
		{ pi, runtime, ctx, workerCtx, resolved, resolver, entries, contextWindow, maxChunkTokens, maxChunks, signal },
		initialRemaining,
	);
}
