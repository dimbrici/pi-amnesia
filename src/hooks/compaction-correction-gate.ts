import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type ReflectorResult, runReflector } from "../agents/reflector/agent.js";
import type { StreamableModelRegistry } from "../agents/worker-stream.js";
import { debugLog } from "../debug-log.js";
import type { ResolveResult, Runtime } from "../runtime.js";
import {
	AMNESIA_OBSERVATIONS_RECORDED,
	type Entry,
	foldLedger,
	hasUnreflectedCorrection,
	latestCoverageMarkerId,
} from "../session-ledger/index.js";
import {
	type ConsolidationCtx,
	type ModelResolver,
	makeModelResolver,
	persistReflectorResult,
	runStageWithFallback,
	selectReflectorMemory,
	toConsolidationCtx,
	workerThinkingLevel,
} from "./consolidation-trigger.js";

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
	ctx.ui.notify("Amnesia: running reflector before compaction to reconcile unreflected corrections", "info");
}

function handleGateError(ctx: ExtensionContext, error: unknown, signal?: AbortSignal): void {
	if (signal?.aborted) return;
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
	signal?: AbortSignal;
}): Promise<{ ok: true; result: ReflectorResult | undefined } | { ok: false }> {
	const { runtime, ctx, workerCtx, resolved, resolver, entries, signal } = options;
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
				);
				return runReflector({
					model: worker.model as Parameters<typeof runReflector>[0]["model"],
					apiKey: worker.apiKey,
					headers: worker.headers,
					env: worker.env,
					reflections: memory.reflections,
					observations: memory.observations,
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
	if (runtime.consolidationInFlight || signal?.aborted || !hasUnreflectedCorrection(entries)) return undefined;
	return latestCoverageMarkerId(entries, AMNESIA_OBSERVATIONS_RECORDED);
}

/**
 * Compaction correction gate (D-24): when observations recorded after the
 * latest reflection coverage marker carry the `"correction"` tag (D-43), run
 * one synchronous reflector pass inside `session_before_compact` so any
 * reflection supersession lands before the compaction summary is rendered.
 */
export async function runCompactionCorrectionGate(args: CorrectionGateArgs): Promise<CorrectionGateResult> {
	const { pi, runtime, ctx, entries, signal } = args;
	const skipped: CorrectionGateResult = { ran: false, recordedReflections: 0, supersededCount: 0, entries };
	const observationCoverageId = correctionGateCoverageId(runtime, entries, signal);
	if (!observationCoverageId) return skipped;

	const workerCtx = toConsolidationCtx(ctx);
	const resolver = makeModelResolver(runtime, workerCtx);
	const resolved = await resolver.resolve("reflector");
	if (!resolved) {
		debugLog("compaction.correction_gate.model_unavailable", {});
		return skipped;
	}

	notifyGateStart(runtime, ctx);
	const outcome = await invokeGateReflector({ runtime, ctx, workerCtx, resolved, resolver, entries, signal });
	if (!outcome.ok || signal?.aborted) return { ran: true, recordedReflections: 0, supersededCount: 0, entries };

	const persisted = persistReflectorResult(pi, outcome.result, observationCoverageId);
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
