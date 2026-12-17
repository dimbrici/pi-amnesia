import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { observationPoolMetrics } from "../agents/reflector/pool.js";
import { resolveCompactAfterTokens } from "../config.js";
import { compactionProgress as compactionProgressFor, progressLabel } from "../hooks/compaction-trigger.js";
import type { Runtime } from "../runtime.js";
import {
	diffProjection,
	type Entry,
	foldLedger,
	fullProjection,
	observedTokensSinceLastCompaction,
	observedTokensSinceReflectionCoverage,
	rawTokensSinceLastCompaction,
	rawTokensSinceObservationCoverage,
	visibleProjection,
} from "../session-ledger/index.js";
import {
	BLOCK_LIMITS_TOKENS,
	blockTokenCount,
	foldWorkingContext,
	WORKING_CONTEXT_BLOCKS,
} from "../working-context/index.js";

function pct(current: number, total: number): number {
	return total > 0 ? Math.round((current / total) * 100) : 0;
}

function tokenSum(items: { tokenCount: number }[]): number {
	return items.reduce((sum, item) => sum + item.tokenCount, 0);
}

function addedSuffix(count: number): string | undefined {
	return count > 0 ? `+${count.toLocaleString()}` : undefined;
}

function removedSuffix(count: number): string | undefined {
	return count > 0 ? `-${count.toLocaleString()}` : undefined;
}

function appendSuffixes(line: string, suffixes: (string | undefined)[]): string {
	const rendered = suffixes.filter((suffix): suffix is string => suffix !== undefined);
	return rendered.length > 0 ? `${line} ${rendered.join(" ")}` : line;
}

function formatPassiveLines(passive: boolean): string[] {
	if (!passive) return [];
	return [
		"── Mode ──",
		"Passive: automatic memory workers and auto-compaction disabled; manual/Pi compaction, commands, and recall remain active",
		"",
	];
}

function formatTitledSection(title: string, items: string[]): string[] {
	return items.length > 0 ? ["", `── ${title} ──`, ...items] : [];
}

function formatInFlightLines(runtime: Runtime): string[] {
	const items: string[] = [];
	if (runtime.consolidationInFlight) {
		const phase = runtime.consolidationPhase ? ` (${runtime.consolidationPhase})` : "";
		items.push(`Consolidation: running${phase}`);
	}
	if (runtime.compactInFlight) items.push("Auto-compaction: running");
	if (runtime.compactHookInFlight) items.push("Compaction hook: running");
	return formatTitledSection("In flight", items);
}

function formatLastErrorLines(runtime: Runtime): string[] {
	const items: string[] = [];
	if (runtime.lastObserverError) items.push(`Observer: ${runtime.lastObserverError}`);
	if (runtime.lastReflectorError) items.push(`Reflector: ${runtime.lastReflectorError}`);
	if (runtime.lastCuratorError) items.push(`Curator: ${runtime.lastCuratorError}`);
	return formatTitledSection("Last error", items);
}

function formatWorkingContextStatusLine(entries: Entry[]): string {
	const wc = foldWorkingContext(entries);
	let totalLines = 0;
	const parts: string[] = [];
	for (const block of WORKING_CONTEXT_BLOCKS) {
		const lines = wc.blocks[block];
		totalLines += lines.length;
		if (lines.length > 0) {
			parts.push(`${block} ~${blockTokenCount(lines)}/${BLOCK_LIMITS_TOKENS[block]}`);
		}
	}
	if (totalLines === 0) return "Working context: 0 lines";
	const suffix = totalLines === 1 ? "line" : "lines";
	return `Working context: ${totalLines} ${suffix} (${parts.join(", ")} tokens)`;
}

function formatStatusReport(entries: Entry[], runtime: Runtime, contextWindow: number | undefined): string {
	const folded = foldLedger(entries);
	const visible = visibleProjection(entries);
	const full = fullProjection(entries);
	const drift = diffProjection(visible, full);

	const visibleObservationTokens = tokenSum(visible.observations);
	const visibleReflectionTokens = tokenSum(visible.reflections);
	const activeObservationPool = observationPoolMetrics(
		folded.activeObservations,
		runtime.config.observationsPoolTargetTokens,
	);
	const observationLine = appendSuffixes(
		`Observations: ${folded.observations.length} recorded / ${folded.droppedObservationIds.size} dropped / ${folded.activeObservations.length} active / ${visible.observations.length} visible`,
		[addedSuffix(drift.observationsOnlyInFull.length), removedSuffix(drift.droppedOnlyInFull.length)],
	);
	const reflectionLine = appendSuffixes(
		`Reflections:  ${folded.reflections.length} recorded / ${visible.reflections.length} visible`,
		[addedSuffix(drift.reflectionsOnlyInFull.length)],
	);
	const obsProgress = rawTokensSinceObservationCoverage(entries);
	const reflectionProgress = observedTokensSinceReflectionCoverage(entries);
	const reflectionThreshold = runtime.config.reflectAfterTokens;
	const compactionProgress = compactionProgressFor(runtime, entries);
	const unobservedSinceCompaction = Math.max(
		0,
		rawTokensSinceLastCompaction(entries) - observedTokensSinceLastCompaction(entries),
	);
	const compactThreshold = resolveCompactAfterTokens(runtime.config, contextWindow);

	const lines = [
		...formatPassiveLines(runtime.config.passive === true),
		"── Memory ──",
		observationLine,
		reflectionLine,
		formatWorkingContextStatusLine(entries),
		"",
		"── Activity ──",
		`Next observation: ~${obsProgress.toLocaleString()} / ${runtime.config.observeAfterTokens.toLocaleString()} tokens (${pct(obsProgress, runtime.config.observeAfterTokens)}%)`,
		reflectionThreshold === 0
			? `Next reflection:  at compaction (~${reflectionProgress.toLocaleString()} observed tokens pending)`
			: `Next reflection:  ~${reflectionProgress.toLocaleString()} / ${reflectionThreshold.toLocaleString()} observed tokens (${pct(reflectionProgress, reflectionThreshold)}%)`,
		`Next compaction:  ~${compactionProgress.toLocaleString()} / ${compactThreshold.toLocaleString()} ${progressLabel(runtime)} source tokens (${pct(compactionProgress, compactThreshold)}%)`,
		`Observer backlog: ~${unobservedSinceCompaction.toLocaleString()} unobserved source tokens since the compaction boundary`,
		`Visible observation pool: ~${visibleObservationTokens.toLocaleString()} / ${runtime.config.observationsPoolMaxTokens.toLocaleString()} tokens (${pct(visibleObservationTokens, runtime.config.observationsPoolMaxTokens)}%)`,
		`Active observation pool: ~${activeObservationPool.observationTokens.toLocaleString()} / ${runtime.config.observationsPoolTargetTokens.toLocaleString()} target tokens (${pct(activeObservationPool.observationTokens, runtime.config.observationsPoolTargetTokens)}%)`,
		`Reflection pool:         ~${visibleReflectionTokens.toLocaleString()} tokens`,
		...formatInFlightLines(runtime),
		...formatLastErrorLines(runtime),
	];
	return lines.join("\n");
}

export function registerStatusCommand(pi: ExtensionAPI, runtime: Runtime): void {
	pi.registerCommand("amnesia:status", {
		description: "Show amnesia memory status",
		handler: async (_args, ctx) => {
			runtime.ensureConfig(ctx.cwd);
			const entries = ctx.sessionManager.getBranch() as Entry[];
			const contextWindow = typeof ctx.model?.contextWindow === "number" ? ctx.model.contextWindow : undefined;
			ctx.ui.notify(formatStatusReport(entries, runtime, contextWindow), "info");
		},
	});
}
