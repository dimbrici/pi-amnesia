import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type ReflectorResult, runReflector } from "../agents/reflector/agent.js";
import { reflectionSupportCounts } from "../agents/reflector/coverage.js";
import { observationPoolMetrics } from "../agents/reflector/pool.js";
import { selectDropCandidates } from "../agents/reflector/pruning.js";
import type { StreamableModelRegistry } from "../agents/worker-stream.js";
import { resolveWorkerMemoryMaxTokens } from "../config.js";
import { debugLog } from "../debug-log.js";
import type { Runtime } from "../runtime.js";
import {
	AMNESIA_OBSERVATIONS_DROPPED,
	AMNESIA_OBSERVATIONS_RECORDED,
	AMNESIA_REFLECTIONS_RECORDED,
	AMNESIA_REFLECTIONS_SUPERSEDED,
	boundWorkerMemory,
	buildObservationsDroppedData,
	buildReflectionsRecordedData,
	buildReflectionsSupersededData,
	type Entry,
	foldLedger,
	fullProjection,
	latestCoverageMarkerId,
	observedTokensSinceReflectionCoverage,
	type Reflection,
	rankRelatedReflections,
} from "../session-ledger/index.js";
import {
	AMNESIA_WORKING_CONTEXT_UPDATED,
	applyWorkingContextEdits,
	buildWorkingContextUpdatedData,
	CURATOR_MANAGED_BLOCKS,
	countRecallsByMemoryId,
	type FoldedWorkingContext,
	foldWorkingContext,
	type WorkingContextEdit,
} from "../working-context/index.js";
import {
	appendEntry,
	type ConsolidationCtx,
	consolidationSignal,
	type ModelResolver,
	notifyWorker,
	type ResolvedModel,
	realContextTokens,
	resolveStageModel,
	runStageWithFallback,
	stageTokens,
	workerStopped,
	workerThinkingLevel,
} from "./worker-runner.js";

export type PersistedReflectionOutcome = {
	recordedReflections: Reflection[];
	supersededCount: number;
	coversUpToId?: string;
	workingContextUpdated?: boolean;
};

export function persistReflectorResult(
	pi: ExtensionAPI,
	result: ReflectorResult | undefined,
	coversUpToId: string,
): PersistedReflectionOutcome {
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
	workingContext?: FoldedWorkingContext,
) {
	const cited = reflectionSupportCounts(folded.activeReflections);
	const unreflected = folded.activeObservations.filter((observation) => !cited.has(observation.id));
	const related = rankRelatedReflections(
		folded.activeReflections,
		unreflected.length > 0 ? unreflected : folded.activeObservations,
	);
	const pinnedIds: string[] = [];
	if (workingContext) {
		for (const block of CURATOR_MANAGED_BLOCKS) {
			for (const line of workingContext.blocks[block]) {
				if (line.sourceReflectionId) pinnedIds.push(line.sourceReflectionId);
			}
		}
	}
	const priorityReflectionIds = [...new Set([...pinnedIds, ...related.map((reflection) => reflection.id)])];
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
	workingContext: FoldedWorkingContext,
	recallCounts: ReadonlyMap<string, number>,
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
				workingContext,
			);
			return runReflector({
				model: worker.model as Model<Api>,
				apiKey: worker.apiKey,
				headers: worker.headers,
				env: worker.env,
				reflections: reflectorMemory.reflections,
				allActiveReflections: folded.activeReflections,
				observations: reflectorMemory.observations,
				...(maxObservationDrops !== undefined ? { maxObservationDrops } : {}),
				workingContext,
				recallCounts,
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

/**
 * Re-validate automated working-context edits against the latest branch state right before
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

function currentBranchOrFallback(ctx: ConsolidationCtx, fallback: Entry[]): Entry[] {
	return (ctx.sessionManager?.getBranch?.() as Entry[] | undefined) ?? fallback;
}

function persistReflectorSideEffects(options: {
	pi: ExtensionAPI;
	ctx: ConsolidationCtx;
	fallbackEntries: Entry[];
	result: ReflectorResult;
	persisted: PersistedReflectionOutcome;
	observationCoverageId: string;
	targetTokens: number;
	maxDropsAllowed: number | undefined;
}): boolean {
	const { pi, ctx, fallbackEntries, result, persisted, observationCoverageId, targetTokens, maxDropsAllowed } = options;
	const proposedIds = result.proposedObservationDropIds;
	if (maxDropsAllowed && persisted.recordedReflections.length > 0 && proposedIds?.length) {
		persistReflectorDrops(
			pi,
			currentBranchOrFallback(ctx, fallbackEntries),
			proposedIds,
			observationCoverageId,
			targetTokens,
			maxDropsAllowed,
		);
	}
	if (result.workingContextEdits?.length) {
		const accepted = persistCuratorEdits(
			pi,
			currentBranchOrFallback(ctx, fallbackEntries),
			result.workingContextEdits,
			observationCoverageId,
		);
		return accepted.length > 0;
	}
	return false;
}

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
	const workingContext = foldWorkingContext(entries);
	const recallCounts = countRecallsByMemoryId(entries);
	const targetTokens = runtime.config.observationsPoolTargetTokens;
	const maxDropsAllowed = allowDrops
		? observationPoolMetrics(folded.activeObservations, targetTokens).maxDropsAllowed
		: undefined;
	const originalTipId = entries.at(-1)?.id;
	const result = await invokeReflectorWorker(
		runtime,
		ctx,
		resolved,
		resolver,
		folded,
		maxDropsAllowed,
		workingContext,
		recallCounts,
		signal,
	);
	if (workerStopped(ctx, signal)) return undefined;
	if (!result) return { recordedReflections: [], supersededCount: 0 };

	const latestEntries = currentBranchOrFallback(ctx, entries);
	if (!latestEntries.some((entry) => entry.id === originalTipId)) {
		debugLog("reflector.branch_changed", { originalTipId });
		return { recordedReflections: [], supersededCount: 0 };
	}

	const persisted = persistReflectorResult(pi, result, observationCoverageId);
	const workingContextUpdated = persistReflectorSideEffects({
		pi,
		ctx,
		fallbackEntries: latestEntries,
		result,
		persisted,
		observationCoverageId,
		targetTokens,
		maxDropsAllowed,
	});
	return workingContextUpdated ? { ...persisted, workingContextUpdated: true } : persisted;
}

export async function runReflectorStage(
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
