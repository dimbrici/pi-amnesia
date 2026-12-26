import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { ObserverStreamError } from "../agents/observer/agent.js";
import { resolveObserverChunkMaxTokens, resolveWorkerMemoryMaxTokens } from "../config.js";
import { debugLog } from "../debug-log.js";
import type { Runtime } from "../runtime.js";
import { serializeSourceAddressedBranchEntries } from "../serialize.js";
import {
	AMNESIA_OBSERVATIONS_RECORDED,
	boundWorkerMemory,
	buildObservationsRecordedData,
	type Entry,
	fullProjection,
	isSourceEntry,
	latestCoverageIndex,
	latestCoverageMarkerId,
	type Observation,
	observationToSummaryLine,
	rawTokensSinceObservationCoverage,
	reflectionToSummaryLine,
} from "../session-ledger/index.js";
import {
	appendEntry,
	type ConsolidationCtx,
	consolidationSignal,
	debugSessionMetadata,
	invokeObserverChunk,
	type ModelResolver,
	notifyWorker,
	observerChunkContextWindow,
	realContextTokens,
	resolveStageModel,
	type StageOutcome,
	stageTokens,
	wasAborted,
} from "./worker-runner.js";

function sourceEntriesAfter(entries: Entry[], index: number): Entry[] {
	return entries.slice(index + 1).filter(isSourceEntry);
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

export async function runObserverStage(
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
		observations = await invokeObserverChunk({
			runtime,
			ctx,
			resolved,
			resolver,
			priorReflections,
			priorObservations,
			chunk,
			allowedSourceEntryIds: sourceEntryIds,
			signal: consolidationSignal(runtime),
		});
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
