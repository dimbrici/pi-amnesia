import {
	type ExtensionAPI,
	type ExtensionContext,
	type SessionBeforeCompactEvent,
	type SessionEntry,
	sessionEntryToContextMessages,
} from "@earendil-works/pi-coding-agent";

import { resolveCompactionMaxRetainedTokens, resolveCompactionSummaryMaxTokens } from "../config.js";
import { type DebugLogContext, debugLog, withDebugLogContext } from "../debug-log.js";
import type { Runtime } from "../runtime.js";
import {
	AMNESIA_OBSERVATIONS_RECORDED,
	buildCompactionProjection,
	compactionRangeStartIndex,
	type Entry,
	entryIndexForId,
	latestCoverageIndex,
	latestCoverageMarkerId,
	mergeFileLists,
	previousFileLists,
	rawTokensAfterIndex,
	renderSummaryWithBudget,
	type UnobservedSourceSpan,
	unobservedSourceSpanBefore,
} from "../session-ledger/index.js";
import { estimateStringTokens } from "../tokens.js";
import { pinnedReflectionIds } from "../working-context/index.js";
import { catchUpObserver } from "./compaction-catch-up.js";
import { runCompactionCorrectionGate } from "./compaction-correction-gate.js";

const DEFAULT_OBSERVATIONS_POOL_MAX_TOKENS = 20_000;

function observationsPoolMaxTokens(runtime: Runtime): number {
	const value = (runtime.config as { observationsPoolMaxTokens?: unknown }).observationsPoolMaxTokens;
	return typeof value === "number" && Number.isFinite(value) && value > 0
		? value
		: DEFAULT_OBSERVATIONS_POOL_MAX_TOKENS;
}

/**
 * Context-visible message roles Pi accepts as a compaction cut point (mirrors
 * Pi's `isCutPointMessage`): never a tool result, which must follow its call.
 * Cutting at an assistant message keeps its tool results with it.
 */
const CUT_POINT_ROLES = new Set(["user", "assistant", "bashExecution", "custom", "branchSummary", "compactionSummary"]);

function isCutPointEntry(entry: Entry): boolean {
	if (entry.type === "compaction") return false;
	try {
		return sessionEntryToContextMessages(entry as unknown as SessionEntry).some((message) =>
			CUT_POINT_ROLES.has(message.role),
		);
	} catch {
		return false;
	}
}

/** Nearest valid cut point at or before `index`, not before `startIndex`; -1 when none. */
function findCutPointAtOrBefore(entries: Entry[], index: number, startIndex: number): number {
	for (let i = Math.min(index, entries.length - 1); i >= startIndex && i >= 0; i--) {
		if (isCutPointEntry(entries[i])) return i;
	}
	return -1;
}

export type CompactionCut = {
	/** First entry Pi keeps in context. */
	firstKeptEntryId: string;
	/** Entry through which the memory ledger is folded into the rendered summary. */
	foldThroughEntryId: string;
};

export type CompactionCutResolution =
	| { kind: "cut"; cut: CompactionCut; gap?: UnobservedSourceSpan; retainedTokens?: number }
	| { kind: "delegate"; reason: string; gap: UnobservedSourceSpan };

function resolveCoveredCut(entries: Entry[], firstKeptEntryId: string, cutIndex: number): CompactionCutResolution {
	// The observer may have passed Pi's cut: a chunk that straddles it also
	// describes source Pi is about to discard. Folding only through the cut
	// would leave that chunk out, so fold through the coverage frontier (a
	// kept source that an observation also describes is redundant, never
	// lost). `foldThroughEntryId` is what a later compaction replays.
	if (latestCoverageIndex(entries, AMNESIA_OBSERVATIONS_RECORDED) > cutIndex) {
		const coverageMarkerId = latestCoverageMarkerId(entries, AMNESIA_OBSERVATIONS_RECORDED);
		if (coverageMarkerId) return { kind: "cut", cut: { firstKeptEntryId, foldThroughEntryId: coverageMarkerId } };
	}
	return { kind: "cut", cut: { firstKeptEntryId, foldThroughEntryId: firstKeptEntryId } };
}

function findCompactableCutIndex(entries: Entry[], gap: UnobservedSourceSpan): number | undefined {
	// Only source the observer has covered inside the current compaction range
	// can be folded. Compare source tokens, not indices: Pi's retention
	// boundary may sit on a metadata entry (memory ledger rows carry no context
	// tokens), and cutting one entry past it would free nothing while writing a
	// new compaction entry every time Pi's threshold fires.
	const rangeStart = compactionRangeStartIndex(entries);
	if (latestCoverageIndex(entries, AMNESIA_OBSERVATIONS_RECORDED) < rangeStart) return undefined;
	const safeCutIndex = findCutPointAtOrBefore(entries, gap.firstIndex, rangeStart);
	if (safeCutIndex <= rangeStart) return undefined;
	const freedTokens = rawTokensAfterIndex(entries, rangeStart - 1) - rawTokensAfterIndex(entries, safeCutIndex - 1);
	return freedTokens > 0 ? safeCutIndex : undefined;
}

function resolveRetainedCut(
	entries: Entry[],
	gap: UnobservedSourceSpan,
	options: { maxRetainedTokens: number; reason?: string },
): CompactionCutResolution {
	// Overflow recovery must free context now; retaining more than Pi asked
	// for risks overflowing again on the retried turn.
	if (options.reason === "overflow") return { kind: "delegate", reason: "overflow recovery", gap };

	const coverageMarkerId = latestCoverageMarkerId(entries, AMNESIA_OBSERVATIONS_RECORDED);
	if (!coverageMarkerId) return { kind: "delegate", reason: "no observation coverage", gap };

	const safeCutIndex = findCompactableCutIndex(entries, gap);
	if (safeCutIndex === undefined) return { kind: "delegate", reason: "nothing observed can be compacted", gap };

	const retainedTokens = rawTokensAfterIndex(entries, safeCutIndex - 1);
	if (retainedTokens > options.maxRetainedTokens) {
		return {
			kind: "delegate",
			reason: `retaining ~${retainedTokens.toLocaleString()} tokens exceeds the ~${options.maxRetainedTokens.toLocaleString()}-token budget`,
			gap,
		};
	}

	return {
		kind: "cut",
		cut: { firstKeptEntryId: entries[safeCutIndex].id, foldThroughEntryId: coverageMarkerId },
		gap,
		retainedTokens,
	};
}

/**
 * Decide where this compaction cuts.
 *
 * Pi proposes `firstKeptEntryId` from its own `keepRecentTokens` budget. The
 * observer may not have reached that point yet: every source entry between the
 * observation frontier and Pi's cut would then be discarded with no memory
 * describing it. When that happens, retain those entries by moving the
 * boundary back to the nearest valid cut point at or before the first
 * unobserved entry (the entry itself, or the assistant message whose tool
 * result it is), and fold every recorded observation into the summary (a
 * retained source that is also described by an observation is redundant,
 * never lost). If retaining is not possible, or exceeds the retained-tail
 * budget, delegate to Pi's native summarizer so the pre-cut context is
 * summarized instead of dropped.
 */
export function resolveCompactionCut(
	entries: Entry[],
	firstKeptEntryId: string,
	options: { maxRetainedTokens: number; reason?: string },
): CompactionCutResolution {
	const cutIndex = entryIndexForId(entries, firstKeptEntryId);
	if (cutIndex === -1) return { kind: "cut", cut: { firstKeptEntryId, foldThroughEntryId: firstKeptEntryId } };

	const gap = unobservedSourceSpanBefore(entries, cutIndex);
	if (!gap) return resolveCoveredCut(entries, firstKeptEntryId, cutIndex);
	return resolveRetainedCut(entries, gap, options);
}

function gapLabel(gap: UnobservedSourceSpan): string {
	return `${gap.entryCount} source entr${gap.entryCount === 1 ? "y" : "ies"} (~${gap.tokens.toLocaleString()} tokens)`;
}

function debugContext(runtime: Runtime, ctx: ExtensionContext): DebugLogContext {
	let sessionId: string | undefined;
	let sessionFile: string | undefined;
	try {
		const manager = ctx.sessionManager as
			| { getSessionId?: () => string; getSessionFile?: () => string | undefined }
			| undefined;
		sessionId = manager?.getSessionId?.();
		sessionFile = manager?.getSessionFile?.();
	} catch {
		// Debug metadata is best-effort.
	}
	return {
		enabled: runtime.config.debugLog === true,
		cwd: ctx.cwd,
		sessionId,
		sessionFile,
		runId: `compaction-${Date.now().toString(36)}`,
	};
}

function notifyCompaction(ctx: ExtensionContext, message: string, level: "info" | "warning"): void {
	if (ctx.hasUI) ctx.ui.notify(message, level);
}

function canRunCompactionCatchUp(runtime: Runtime, entries: Entry[]): boolean {
	return (
		runtime.config.compactionCatchUpMaxChunks > 0 &&
		!runtime.consolidationInFlight &&
		latestCoverageMarkerId(entries, AMNESIA_OBSERVATIONS_RECORDED) !== undefined
	);
}

async function maybeCatchUpBeforeCompaction(options: {
	pi: ExtensionAPI;
	event: SessionBeforeCompactEvent;
	ctx: ExtensionContext;
	runtime: Runtime;
	entries: Entry[];
	resolution: CompactionCutResolution;
	firstKeptEntryId: string;
	maxRetainedTokens: number;
	reason?: string;
}): Promise<{ entries: Entry[]; resolution: CompactionCutResolution }> {
	const { pi, event, ctx, runtime, entries, resolution, firstKeptEntryId, maxRetainedTokens, reason } = options;
	// The background observer is behind Pi's cut. Rather than retaining the
	// tail or handing the whole range to Pi's native summarizer, observe the
	// gap now: Pi waits for this hook, so the memory model has the server to
	// itself, and observations are durable where a native summary is not.
	if (!resolution.gap || !canRunCompactionCatchUp(runtime, entries)) {
		return { entries, resolution };
	}
	const catchUp = await catchUpObserver({
		pi,
		runtime,
		ctx,
		entries,
		gap: resolution.gap,
		maxChunks: runtime.config.compactionCatchUpMaxChunks,
		signal: event.signal,
	});
	debugLog("compaction.catch_up", {
		...catchUp,
		gapEntries: resolution.gap.entryCount,
		gapTokens: resolution.gap.tokens,
	});
	if (catchUp.chunksRecorded <= 0) return { entries, resolution };
	const updatedEntries = (ctx.sessionManager?.getBranch?.() as Entry[] | undefined) ?? entries;
	return {
		entries: updatedEntries,
		resolution: resolveCompactionCut(updatedEntries, firstKeptEntryId, { maxRetainedTokens, reason }),
	};
}

function checkRetainedPlusSummaryBudget(
	resolution: Extract<CompactionCutResolution, { kind: "cut" }>,
	summary: string,
	maxRetainedTokens: number,
): CompactionCutResolution {
	// A moved cut keeps the unobserved tail AND adds the rendered memory on
	// top of it. Both must fit the budget, or Pi's threshold fires again
	// right after this compaction and the next hook call can only delegate.
	if (!resolution.gap || resolution.retainedTokens === undefined) return resolution;
	const summaryTokens = estimateStringTokens(summary);
	if (resolution.retainedTokens + summaryTokens <= maxRetainedTokens) return resolution;
	return {
		kind: "delegate",
		gap: resolution.gap,
		reason: `retaining ~${resolution.retainedTokens.toLocaleString()} tokens plus a ~${summaryTokens.toLocaleString()}-token memory summary exceeds the ~${maxRetainedTokens.toLocaleString()}-token budget`,
	};
}

function renderCutMemory(options: {
	entries: Entry[];
	resolution: Extract<CompactionCutResolution, { kind: "cut" }>;
	runtime: Runtime;
	ctx: ExtensionContext;
	summaryMaxTokens: number;
	maxRetainedTokens: number;
	files: ReturnType<typeof mergeFileLists>;
}): {
	projection: ReturnType<typeof buildCompactionProjection>;
	summary: string;
	resolution: CompactionCutResolution;
} {
	const { entries, resolution, runtime, ctx, summaryMaxTokens, maxRetainedTokens, files } = options;
	const projection = buildCompactionProjection(entries, resolution.cut.foldThroughEntryId, {
		observationsPoolMaxTokens: observationsPoolMaxTokens(runtime),
	});
	// Pinned reflections already ride in `<amnesia_project>` / `<amnesia_user>` /
	// `<amnesia_task>` via `working-context-hook.ts`. Omit them from the rendered
	// summary to avoid duplicating them and to leave more summary budget for
	// observations and unpinned reflections, while keeping `projection.details`
	// complete. Fall back if omitting them would leave zero records to render.
	const pinnedIds = pinnedReflectionIds(entries);
	const unpinnedReflections =
		pinnedIds.size > 0
			? projection.reflections.filter((reflection) => !pinnedIds.has(reflection.id))
			: projection.reflections;
	const summaryReflections =
		unpinnedReflections.length > 0 || projection.observations.length > 0 ? unpinnedReflections : projection.reflections;
	const rendered = renderSummaryWithBudget(summaryReflections, projection.observations, {
		maxTokens: summaryMaxTokens,
		files,
	});
	let summary = rendered.text;
	// A summary that kept no record would replace older context with only
	// instructions and an omission notice. Decline instead, so Pi's native
	// summarizer preserves the facts.
	const hadRecords = summaryReflections.length + projection.observations.length > 0;
	if (hadRecords && rendered.reflections.length + rendered.observations.length === 0) {
		debugLog("compaction.summary_budget_empty", {
			summaryMaxTokens,
			reflections: summaryReflections.length,
			observations: projection.observations.length,
		});
		notifyCompaction(
			ctx,
			`Amnesia: no memory record fits the ~${summaryMaxTokens.toLocaleString()}-token summary budget; delegating to Pi's native summarizer`,
			"warning",
		);
		summary = "";
	}
	return {
		projection,
		summary,
		resolution: checkRetainedPlusSummaryBudget(resolution, summary, maxRetainedTokens),
	};
}

function logObserverBehind(
	firstKeptEntryId: string,
	resolution: CompactionCutResolution,
	summary: string,
	maxRetainedTokens: number,
): void {
	if (!resolution.gap) return;
	debugLog("compaction.observer_behind", {
		proposedFirstKeptEntryId: firstKeptEntryId,
		unobservedEntries: resolution.gap.entryCount,
		unobservedTokens: resolution.gap.tokens,
		outcome: resolution.kind,
		...(resolution.kind === "cut"
			? {
					firstKeptEntryId: resolution.cut.firstKeptEntryId,
					foldThroughEntryId: resolution.cut.foldThroughEntryId,
					retainedTokens: resolution.retainedTokens,
					summaryTokens: estimateStringTokens(summary),
					maxRetainedTokens,
				}
			: { reason: resolution.reason }),
	});
}

async function handleCompaction(
	pi: ExtensionAPI,
	event: SessionBeforeCompactEvent,
	ctx: ExtensionContext,
	runtime: Runtime,
) {
	const { preparation, branchEntries } = event;
	const { firstKeptEntryId, tokensBefore } = preparation;
	const contextWindow = typeof ctx.model?.contextWindow === "number" ? ctx.model.contextWindow : undefined;
	const maxRetainedTokens = resolveCompactionMaxRetainedTokens(runtime.config, contextWindow);
	const summaryMaxTokens = resolveCompactionSummaryMaxTokens(runtime.config, contextWindow);
	const reason = (event as { reason?: string }).reason;
	const initialEntries = branchEntries as Entry[];
	const initialResolution = resolveCompactionCut(initialEntries, firstKeptEntryId, { maxRetainedTokens, reason });

	const caughtUp = await maybeCatchUpBeforeCompaction({
		pi,
		event,
		ctx,
		runtime,
		entries: initialEntries,
		resolution: initialResolution,
		firstKeptEntryId,
		maxRetainedTokens,
		reason,
	});
	let entries = caughtUp.entries;
	let resolution = caughtUp.resolution;
	if (resolution.kind === "cut") {
		const gate = await runCompactionCorrectionGate({ pi, runtime, ctx, entries, signal: event.signal });
		entries = gate.entries;
	}

	// Files read/modified: Pi's own lists for the range being compacted plus the
	// previous compaction's (Pi ignores details written by a hook).
	const files = mergeFileLists(preparation.fileOps, previousFileLists(entries));
	let projection: ReturnType<typeof buildCompactionProjection> | undefined;
	let summary = "";
	if (resolution.kind === "cut") {
		const rendered = renderCutMemory({
			entries,
			resolution,
			runtime,
			ctx,
			summaryMaxTokens,
			maxRetainedTokens,
			files,
		});
		projection = rendered.projection;
		summary = rendered.summary;
		resolution = rendered.resolution;
	}

	logObserverBehind(firstKeptEntryId, resolution, summary, maxRetainedTokens);

	if (resolution.kind === "delegate") {
		notifyCompaction(
			ctx,
			`Amnesia: observer has not reached ${gapLabel(resolution.gap)} before the compaction cut and they cannot be retained (${resolution.reason}); delegating to Pi's native summarizer`,
			"warning",
		);
		// Decline ownership so Pi's native summarizer preserves the pre-cut context.
		return undefined;
	}

	if (!projection || summary.length === 0) {
		// Decline ownership so Pi's native summarizer preserves the pre-cut context.
		return undefined;
	}

	if (resolution.gap) {
		notifyCompaction(
			ctx,
			`Amnesia: observer has not reached ${gapLabel(resolution.gap)} before the compaction cut; keeping them in context until they are observed`,
			"info",
		);
	}

	return {
		compaction: {
			summary,
			firstKeptEntryId: resolution.cut.firstKeptEntryId,
			tokensBefore,
			details: { ...projection.details, readFiles: files.readFiles, modifiedFiles: files.modifiedFiles },
		},
	};
}

export function registerCompactionHook(pi: ExtensionAPI, runtime: Runtime): void {
	pi.on("session_before_compact", async (event: SessionBeforeCompactEvent, ctx: ExtensionContext) => {
		if (runtime.compactHookInFlight) {
			if (ctx.hasUI) {
				ctx.ui.notify("Amnesia: another compaction is already in progress; cancelling duplicate", "warning");
			}
			return { cancel: true };
		}

		runtime.compactHookInFlight = true;
		try {
			runtime.ensureConfig(ctx.cwd);
			return await withDebugLogContext(debugContext(runtime, ctx), () => handleCompaction(pi, event, ctx, runtime));
		} finally {
			runtime.compactHookInFlight = false;
		}
	});
}
