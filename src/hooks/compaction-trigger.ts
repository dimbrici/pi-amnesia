import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { resolveCompactAfterTokens } from "../config.js";
import { observedContextTokensSinceLastCompaction } from "../evict/edits.js";
import type { Runtime } from "../runtime.js";
import {
	type Entry,
	observedTokensSinceLastCompaction,
	rawTokensSinceLastCompaction,
} from "../session-ledger/index.js";
import { isSessionContextActive } from "./session-context.js";

/**
 * Source tokens counted toward the proactive threshold. Normally only tokens
 * the observer has covered: compacting past the frontier would discard entries
 * no memory describes, and Pi's own threshold compaction backstops a stalled
 * observer. When Pi's automatic compaction is disabled there is no backstop,
 * so count raw tokens; the compaction hook still protects unobserved entries
 * (catch-up, retention, or delegation to Pi's native summarizer).
 *
 * With eviction on, observed tokens are counted after context edits: an evicted
 * output no longer fills the context, so compaction becomes the backstop for
 * what eviction cannot shrink instead of a cliff every session hits.
 */
export function compactionProgress(runtime: Runtime, entries: Entry[]): number {
	if (runtime.config.piAutoCompactionEnabled === false) return rawTokensSinceLastCompaction(entries);
	return runtime.config.evict
		? observedContextTokensSinceLastCompaction(entries)
		: observedTokensSinceLastCompaction(entries);
}

export function progressLabel(runtime: Runtime): "observed" | "estimated" {
	return runtime.config.piAutoCompactionEnabled === false ? "estimated" : "observed";
}

type CompactionTriggerCtx = Parameters<Parameters<ExtensionAPI["on"]>[1]>[1];

export function registerCompactionTrigger(pi: ExtensionAPI, runtime: Runtime): void {
	// Pi emits agent_settled only after retries, automatic compaction, and queued
	// continuation have finished, so retry policy stays owned by Pi.
	pi.on("agent_settled", (_event, ctx) => maybeTriggerCompaction(runtime, ctx));
}

type NotifyFn = (message: string, level: "info" | "error") => void;

function createNotifier(runtime: Runtime, ctx: CompactionTriggerCtx): NotifyFn {
	// Capture ctx properties synchronously — the setTimeout + async work below
	// may outlive the extension ctx (stale after session replacement/reload).
	const hasUI = ctx.hasUI;
	const ui = ctx.ui;
	return (message, level) => {
		if (hasUI && !runtime.sessionClosed && isSessionContextActive(ctx)) ui.notify(message, level);
	};
}

function branchEntries(ctx: CompactionTriggerCtx): Entry[] | undefined {
	return ctx.sessionManager?.getBranch?.() as Entry[] | undefined;
}

function buildCompactCallbacks(runtime: Runtime, notify: NotifyFn) {
	return {
		onComplete: () => {
			runtime.compactInFlight = false;
			notify("Amnesia: compaction complete", "info");
		},
		onError: (error: { message: string }) => {
			runtime.compactInFlight = false;
			if (error.message === "Compaction cancelled") {
				// We already notified the user with the real reason before returning { cancel: true }.
				return;
			}
			notify(`Amnesia: ${error.message}`, "error");
		},
	};
}

const waitingForConsolidation = new WeakMap<Runtime, Promise<void>>();

function scheduleAfterConsolidation(runtime: Runtime, ctx: CompactionTriggerCtx): void {
	const inflight = runtime.consolidationPromise;
	if (!inflight || waitingForConsolidation.get(runtime) === inflight) return;
	waitingForConsolidation.set(runtime, inflight);
	void inflight
		.finally(() => {
			if (waitingForConsolidation.get(runtime) === inflight) {
				waitingForConsolidation.delete(runtime);
			}
			if (runtime.sessionClosed || !isSessionContextActive(ctx) || !ctx.isIdle()) return;
			maybeTriggerCompaction(runtime, ctx);
		})
		.catch(() => {
			// Best-effort continuation; consolidation errors are already logged by runtime.
		});
}

function shouldRunDeferredCompaction(
	runtime: Runtime,
	ctx: CompactionTriggerCtx,
	threshold: number,
	notify: NotifyFn,
): boolean {
	if (!ctx.isIdle()) {
		notify("Amnesia: compaction deferred — agent became busy before compaction", "info");
		return false;
	}
	if (runtime.consolidationInFlight) {
		scheduleAfterConsolidation(runtime, ctx);
		return false;
	}
	const currentEntries = branchEntries(ctx);
	if (!currentEntries) return false;
	if (compactionProgress(runtime, currentEntries) < threshold) {
		notify("Amnesia: compaction skipped — another compaction already ran before deferred compaction", "info");
		return false;
	}
	return true;
}

function runDeferredCompaction(runtime: Runtime, ctx: CompactionTriggerCtx, threshold: number, notify: NotifyFn): void {
	if (runtime.sessionClosed || !isSessionContextActive(ctx)) {
		runtime.compactInFlight = false;
		return;
	}
	try {
		if (!shouldRunDeferredCompaction(runtime, ctx, threshold, notify)) {
			runtime.compactInFlight = false;
			return;
		}
		ctx.compact(buildCompactCallbacks(runtime, notify));
	} catch (error) {
		runtime.compactInFlight = false;
		const msg = error instanceof Error ? error.message : String(error);
		notify(`Amnesia: compact threw: ${msg}`, "error");
	}
}

/**
 * Trigger proactive compaction when the observed-source threshold is reached
 * and Pi is idle. Also called after an idle-mode consolidation run finishes, so
 * compaction is not starved by memory work that ran on the same settled event.
 */
export function maybeTriggerCompaction(runtime: Runtime, ctx: CompactionTriggerCtx): void {
	if (runtime.sessionClosed || !isSessionContextActive(ctx)) return;
	runtime.ensureConfig(ctx.cwd);
	if (runtime.config.passive === true || runtime.compactInFlight) return;
	if (runtime.consolidationInFlight) {
		scheduleAfterConsolidation(runtime, ctx);
		return;
	}

	const entries = branchEntries(ctx);
	if (!entries) return;
	const progress = compactionProgress(runtime, entries);
	const contextWindow = typeof ctx.model?.contextWindow === "number" ? ctx.model.contextWindow : undefined;
	const threshold = resolveCompactAfterTokens(runtime.config, contextWindow);
	if (progress < threshold) return;

	const notify = createNotifier(runtime, ctx);
	notify(
		`Amnesia: compaction threshold reached (~${progress.toLocaleString()} ${progressLabel(runtime)} source tokens); triggering compaction`,
		"info",
	);

	runtime.compactInFlight = true;
	setTimeout(() => runDeferredCompaction(runtime, ctx, threshold, notify), 0);
}
