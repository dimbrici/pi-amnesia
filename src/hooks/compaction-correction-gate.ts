import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type ReflectorResult, runReflector } from "../agents/reflector/agent.js";
import { observationPoolMetrics } from "../agents/reflector/pool.js";
import type { StreamableModelRegistry } from "../agents/worker-stream.js";
import { debugLog } from "../debug-log.js";
import type { ResolveResult, Runtime } from "../runtime.js";
import {
	AMNESIA_OBSERVATIONS_RECORDED,
	type Entry,
	foldLedger,
	hasUnreflectedCorrection,
	latestCoverageMarkerId,
	observedTokensSinceReflectionCoverage,
} from "../session-ledger/index.js";
import {
	type ConsolidationCtx,
	type ModelResolver,
	makeModelResolver,
	persistReflectorDrops,
	persistReflectorResult,
	runStageWithFallback,
	selectReflectorMemory,
	toConsolidationCtx,
	workerThinkingLevel,
} from "./consolidation-trigger.js";
import { isSessionContextActive } from "./session-context.js";

type ResolvedModel = Extract<ResolveResult, { ok: true }>;

export type CorrectionGateArgs = {
	pi: ExtensionAPI;
	runtime: Runtime;
	ctx: ExtensionContext;
	entries: Entry[];
	signal?: AbortSignal;
};

export type CorrectionGateResult = {
	ran: boolean;
	recordedReflections: number;
	supersededCount: number;
	entries: Entry[];
};

function notifyGateStart(runtime: Runtime, ctx: ExtensionContext): void {
	if (!runtime.config.showWorkerNotifications || !ctx.hasUI) return;
	ctx.ui.notify("Amnesia: running reflector before compaction", "info");
}

function handleGateError(ctx: ExtensionContext, error: unknown, signal?: AbortSignal): void {
	if (signal?.aborted || !isSessionContextActive(ctx)) return;
	const errorMessage = error instanceof Error ? error.message : String(error);
	debugLog("compaction.correction_gate.error", { errorMessage });
	if (ctx.hasUI) ctx.ui.notify(`Amnesia: pre-compaction reflector failed: ${errorMessage}`, "warning");
}

function refreshBranch(ctx: ExtensionContext, fallback: Entry[]): Entry[] {
	return (ctx.sessionManager?.getBranch?.() as Entry[] | undefined) ?? fallback;
}

async function invokeGateReflector(options: {
	runtime: Runtime;
	ctx: ExtensionContext;
	workerCtx: ConsolidationCtx;
	resolved: ResolvedModel;
	resolver: ModelResolver;
	entries: Entry[];
	maxDrops: number;
	signal?: AbortSignal;
}): Promise<{ ok: true; result: ReflectorResult | undefined } | { ok: false }> {
	const { runtime, ctx, workerCtx, resolved, resolver, entries, maxDrops, signal } = options;
	const folded = foldLedger(entries);
	try {
		const result = await runStageWithFallback(
			workerCtx,
			"reflector",
			resolved,
			resolver,
			(worker) => {
				const memory = selectReflectorMemory(
					runtime,
					folded,
					(worker.model as { contextWindow?: number }).contextWindow,
					maxDrops > 0,
				);
				return runReflector({
					model: worker.model as Parameters<typeof runReflector>[0]["model"],
					apiKey: worker.apiKey,
					headers: worker.headers,
					env: worker.env,
					reflections: memory.reflections,
					observations: memory.observations,
					...(maxDrops > 0 ? { maxObservationDrops: maxDrops } : {}),
					signal,
					maxTurns: runtime.config.agentMaxTurns,
					maxOutputTokens: runtime.config.agentMaxTokens,
					thinkingLevel: workerThinkingLevel(runtime, worker),
					modelRegistry: ctx.modelRegistry as StreamableModelRegistry,
				});
			},
			signal,
		);
		return { ok: true, result };
	} catch (error) {
		handleGateError(ctx, error, signal);
		return { ok: false };
	}
}

function correctionGateCoverageId(runtime: Runtime, entries: Entry[], signal?: AbortSignal): string | undefined {
	if (runtime.consolidationInFlight || signal?.aborted) return undefined;
	const due =
		runtime.config.reflectAfterTokens === 0
			? !runtime.config.passive && observedTokensSinceReflectionCoverage(entries) > 0
			: hasUnreflectedCorrection(entries);
	if (!due) return undefined;
	return latestCoverageMarkerId(entries, AMNESIA_OBSERVATIONS_RECORDED);
}

/** Reflect uncovered observations before folding. Explicit background cadence keeps the correction-only gate. */
export async function runCompactionCorrectionGate(args: CorrectionGateArgs): Promise<CorrectionGateResult> {
	const { pi, runtime, ctx, entries, signal } = args;
	const skipped: CorrectionGateResult = { ran: false, recordedReflections: 0, supersededCount: 0, entries };
	const observationCoverageId = correctionGateCoverageId(runtime, entries, signal);
	if (!observationCoverageId) return skipped;

	const workerCtx = toConsolidationCtx(ctx);
	const resolver = makeModelResolver(runtime, workerCtx);
	const resolved = await resolver.resolve("reflector").catch((error: unknown) => {
		handleGateError(ctx, error, signal);
		return undefined;
	});
	if (!resolved) {
		debugLog("compaction.correction_gate.model_unavailable", {});
		return skipped;
	}

	if (signal?.aborted || !isSessionContextActive(ctx)) return skipped;
	notifyGateStart(runtime, ctx);
	const targetTokens = runtime.config.observationsPoolTargetTokens;
	const maxDrops =
		runtime.config.reflectAfterTokens === 0
			? observationPoolMetrics(foldLedger(entries).activeObservations, targetTokens).maxDropsAllowed
			: 0;
	const originalTipId = entries.at(-1)?.id;
	const outcome = await invokeGateReflector({ runtime, ctx, workerCtx, resolved, resolver, entries, maxDrops, signal });
	if (!outcome.ok || signal?.aborted || !isSessionContextActive(ctx))
		return { ran: true, recordedReflections: 0, supersededCount: 0, entries };

	const latestEntries = refreshBranch(ctx, entries);
	if (!latestEntries.some((entry) => entry.id === originalTipId))
		return { ...skipped, ran: true, entries: latestEntries };
	const persisted = persistReflectorResult(pi, outcome.result, observationCoverageId);
	const proposedDrops = outcome.result?.proposedObservationDropIds;
	if (maxDrops > 0 && persisted.recordedReflections.length > 0 && proposedDrops?.length) {
		persistReflectorDrops(
			pi,
			refreshBranch(ctx, latestEntries),
			proposedDrops,
			observationCoverageId,
			targetTokens,
			maxDrops,
		);
	}
	debugLog("compaction.correction_gate.done", {
		recordedReflections: persisted.recordedReflections.length,
		supersededCount: persisted.supersededCount,
		coversUpToId: persisted.coversUpToId,
	});
	const nextEntries = persisted.coversUpToId ? refreshBranch(ctx, entries) : entries;
	return {
		ran: true,
		recordedReflections: persisted.recordedReflections.length,
		supersededCount: persisted.supersededCount,
		entries: nextEntries,
	};
}
