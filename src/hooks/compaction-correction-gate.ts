import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { debugLog } from "../debug-log.js";
import { formatNotifyError, type Runtime } from "../runtime.js";
import {
	AMNESIA_OBSERVATIONS_RECORDED,
	type Entry,
	hasUnreflectedCorrection,
	latestCoverageMarkerId,
	observedTokensSinceReflectionCoverage,
} from "../session-ledger/index.js";
import { runAndPersistReflector } from "./reflector-stage.js";
import { isSessionContextActive } from "./session-context.js";
import { makeModelResolver, toConsolidationCtx } from "./worker-runner.js";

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

function handleGateError(runtime: Runtime, ctx: ExtensionContext, error: unknown, signal?: AbortSignal): void {
	if (runtime.sessionClosed || signal?.aborted || !isSessionContextActive(ctx)) return;
	const errorMessage = error instanceof Error ? error.message : String(error);
	runtime.lastReflectorError = errorMessage;
	debugLog("compaction.correction_gate.error", { errorMessage });
	if (ctx.hasUI)
		ctx.ui.notify(`Amnesia: pre-compaction reflector failed: ${formatNotifyError(errorMessage)}`, "warning");
}

function refreshBranch(ctx: ExtensionContext, fallback: Entry[]): Entry[] {
	return (ctx.sessionManager?.getBranch?.() as Entry[] | undefined) ?? fallback;
}

function correctionGateCoverageId(runtime: Runtime, entries: Entry[], signal?: AbortSignal): string | undefined {
	if (runtime.sessionClosed || runtime.consolidationInFlight || signal?.aborted || runtime.config.passive) {
		return undefined;
	}
	const due =
		runtime.config.reflectAfterTokens === 0
			? observedTokensSinceReflectionCoverage(entries) > 0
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

	const workerCtx = toConsolidationCtx(ctx, runtime);
	const resolver = makeModelResolver(runtime, workerCtx);
	const resolved = await resolver.resolve("reflector").catch((error: unknown) => {
		handleGateError(runtime, ctx, error, signal);
		return undefined;
	});
	if (!resolved) {
		debugLog("compaction.correction_gate.model_unavailable", {});
		return skipped;
	}

	if (runtime.sessionClosed || signal?.aborted || !isSessionContextActive(ctx)) return skipped;
	notifyGateStart(runtime, ctx);

	let persisted: Awaited<ReturnType<typeof runAndPersistReflector>>;
	try {
		persisted = await runAndPersistReflector({
			pi,
			runtime,
			ctx: workerCtx,
			resolved,
			resolver,
			entries,
			observationCoverageId,
			allowDrops: runtime.config.reflectAfterTokens === 0,
			signal,
		});
	} catch (error) {
		handleGateError(runtime, ctx, error, signal);
		return { ran: true, recordedReflections: 0, supersededCount: 0, entries };
	}

	if (!persisted) return { ran: true, recordedReflections: 0, supersededCount: 0, entries };
	debugLog("compaction.correction_gate.done", {
		recordedReflections: persisted.recordedReflections.length,
		supersededCount: persisted.supersededCount,
		coversUpToId: persisted.coversUpToId,
		workingContextUpdated: Boolean(persisted.workingContextUpdated),
	});
	const nextEntries = persisted.coversUpToId || persisted.workingContextUpdated ? refreshBranch(ctx, entries) : entries;
	return {
		ran: true,
		recordedReflections: persisted.recordedReflections.length,
		supersededCount: persisted.supersededCount,
		entries: nextEntries,
	};
}
