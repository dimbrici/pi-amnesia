import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { resolveCompactAfterTokens } from "../config.js";
import type { Runtime } from "../runtime.js";
import { compactionRangeStartIndex, type Entry } from "../session-ledger/index.js";
import { compactionProgress } from "./compaction-trigger.js";

const WARNING = "amnesia.compaction.pressure";

/**
 * True when a pressure warning is already present in the active post-compaction
 * window (starting at `firstKeptEntryId`, not just after the compaction entry).
 * Prevents emitting a duplicate warning when compaction retains an earlier one.
 */
function warnedInActiveWindow(entries: Entry[]): boolean {
	const start = compactionRangeStartIndex(entries);
	for (let index = entries.length - 1; index >= start; index--) {
		const entry = entries[index];
		if (entry.type === "custom_message" && entry.customType === WARNING) return true;
	}
	return false;
}

function buildPressureMessage(activeTools: readonly string[]): string {
	const guidance = activeTools.includes("working_context")
		? "If needed, use working_context to keep active goals or unresolved decisions available after compaction."
		: "Keep any unresolved goals or decisions clear in your reply before compaction.";
	return `Amnesia: compaction is approaching. ${guidance} Continue the current task.`;
}

export function registerMemoryPressureHook(pi: ExtensionAPI, runtime: Runtime): void {
	pi.on("before_agent_start", (_event, ctx) => {
		runtime.ensureConfig(ctx.cwd);
		const ratio = runtime.config.memoryPressureRatio;
		if (runtime.config.passive || ratio === 0) return;
		const entries = ctx.sessionManager.getBranch() as Entry[];
		if (warnedInActiveWindow(entries)) return;
		const threshold = resolveCompactAfterTokens(runtime.config, ctx.model?.contextWindow);
		if (compactionProgress(runtime, entries) < Math.ceil(threshold * ratio)) return;
		const activeTools = typeof pi.getActiveTools === "function" ? pi.getActiveTools() : [];
		return {
			message: {
				customType: WARNING,
				content: buildPressureMessage(activeTools),
				display: false,
			},
		};
	});
}
