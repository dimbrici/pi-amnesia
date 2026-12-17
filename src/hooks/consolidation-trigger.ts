import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { debugLog, withDebugLogContext } from "../debug-log.js";
import type { Runtime } from "../runtime.js";
import {
	AMNESIA_OBSERVATIONS_RECORDED,
	AMNESIA_REFLECTIONS_RECORDED,
	type AmnesiaLedgerCustomType,
	type Entry,
	observedTokensSinceReflectionCoverage,
	rawTokensSinceObservationCoverage,
	realTokensSinceAnchor,
} from "../session-ledger/index.js";
import { runObserverStage } from "./observer-stage.js";
import {
	type PersistedReflectionOutcome,
	persistCuratorEdits,
	persistReflectorResult,
	runAndPersistReflector,
	runReflectorStage,
	selectReflectorMemory,
} from "./reflector-stage.js";
import { isSessionContextActive } from "./session-context.js";
import {
	type ConsolidationCtx,
	debugSessionMetadata,
	type ModelResolver,
	makeModelResolver,
	notifyWorker,
	observerChunkContextWindow,
	realContextTokens,
	runGuardedStage,
	runStageWithFallback,
	runWithConsolidationDebugLog,
	toConsolidationCtx,
	workerThinkingLevel,
} from "./worker-runner.js";

export {
	type ConsolidationCtx,
	type ModelResolver,
	makeModelResolver,
	observerChunkContextWindow,
	type PersistedReflectionOutcome,
	persistCuratorEdits,
	persistReflectorResult,
	runAndPersistReflector,
	runStageWithFallback,
	selectReflectorMemory,
	toConsolidationCtx,
	workerThinkingLevel,
};

function stageDue(
	entries: Entry[],
	currentTokens: number | undefined,
	customType: AmnesiaLedgerCustomType,
	rawEstimateFn: (entries: Entry[]) => number,
	threshold: number,
): boolean {
	if (rawEstimateFn(entries) >= threshold) return true;
	if (currentTokens !== undefined) {
		const real = realTokensSinceAnchor(entries, customType, currentTokens);
		if (real !== undefined) return real >= threshold;
	}
	return false;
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

function maybeLaunchConsolidation(
	pi: ExtensionAPI,
	runtime: Runtime,
	ctx: ConsolidationCtx,
): Promise<void> | undefined {
	if (runtime.sessionClosed || !isSessionContextActive(ctx)) return undefined;
	runtime.ensureConfig(ctx.cwd);
	if (runtime.config.passive) return undefined;
	if (runtime.consolidationInFlight || runtime.compactInFlight || runtime.compactHookInFlight) return undefined;

	const entries = ctx.sessionManager.getBranch() as Entry[];
	if (!anyStageDue(entries, runtime, realContextTokens(ctx))) return undefined;

	const runCtx: ConsolidationCtx = {
		...ctx,
		isSessionActive: ctx.isSessionActive ?? (() => !runtime.sessionClosed && isSessionContextActive(ctx)),
	};
	return runtime.launchConsolidationTask(runCtx, () =>
		runWithConsolidationDebugLog(runtime, runCtx, "cons", () => runConsolidationPipeline(pi, runtime, runCtx)),
	);
}

export async function runConsolidationPipeline(
	pi: ExtensionAPI,
	runtime: Runtime,
	ctx: ConsolidationCtx,
): Promise<void> {
	const resolver = makeModelResolver(runtime, ctx);

	const observer = await runGuardedStage(runtime, ctx, "observer", () => runObserverStage(pi, runtime, ctx, resolver));
	if (!observer.ok || observer.value === "abort" || runtime.config.reflectAfterTokens === 0) return;

	await runGuardedStage(runtime, ctx, "reflector", () => runReflectorStage(pi, runtime, ctx, resolver));
}

export function registerConsolidationTrigger(
	pi: ExtensionAPI,
	runtime: Runtime,
	hooks: ConsolidationTriggerHooks = {},
): void {
	pi.on("agent_start", (_event: unknown, ctx: ConsolidationCtx) => {
		handleAgentStart(pi, runtime, ctx);
	});
	pi.on("turn_end", (_event: unknown, ctx: ConsolidationCtx) => {
		if (!isIdleMode(runtime, ctx)) maybeLaunchConsolidation(pi, runtime, ctx);
	});
	pi.on("agent_settled", (_event, ctx) => {
		handleAgentSettled(pi, runtime, ctx, hooks);
	});
	pi.on("session_shutdown", () => {
		runtime.sessionClosed = true;
		runtime.abortConsolidation();
	});
}
