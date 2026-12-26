import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { resolveCompactAfterTokens } from "../config.js";
import type { Runtime } from "../runtime.js";
import { compactionRangeStartIndex, type Entry } from "../session-ledger/index.js";
import { compactionProgress } from "./compaction-trigger.js";

const WARNING = "amnesia.compaction.pressure";

function latestCompactionIndex(entries: readonly Entry[]): number {
	for (let index = entries.length - 1; index >= 0; index--) {
		if (entries[index].type === "compaction") return index;
	}
	return -1;
}

/**
 * True when a pressure warning has already been emitted after the latest
 * compaction entry. Pre-compaction warnings retained past `firstKeptEntryId`
 * are stripped from outgoing context and do not block the next cycle's warning.
 */
function warnedSinceLastCompaction(entries: readonly Entry[]): boolean {
	const start = latestCompactionIndex(entries) + 1;
	for (let index = entries.length - 1; index >= start; index--) {
		const entry = entries[index];
		if (entry.type === "custom_message" && entry.customType === WARNING) return true;
	}
	return false;
}

function countRetainedPreCompactionWarnings(entries: readonly Entry[]): number {
	const cutIndex = latestCompactionIndex(entries);
	if (cutIndex < 0) return 0;
	const start = compactionRangeStartIndex(entries as Entry[]);
	let count = 0;
	for (let index = start; index < cutIndex; index++) {
		const entry = entries[index];
		if (entry.type === "custom_message" && entry.customType === WARNING) count++;
	}
	return count;
}

export function stripPreCompactionPressureWarnings<T extends { role?: unknown; customType?: unknown }>(
	messages: T[],
	entries: readonly Entry[],
): T[] {
	let toStrip = countRetainedPreCompactionWarnings(entries);
	if (toStrip === 0) return messages;
	const filtered: T[] = [];
	let removed = 0;
	for (const message of messages) {
		if (toStrip > 0 && message.role === "custom" && message.customType === WARNING) {
			toStrip--;
			removed++;
			continue;
		}
		filtered.push(message);
	}
	return removed > 0 ? filtered : messages;
}

function buildPressureMessage(activeTools: readonly string[]): string {
	const guidance = activeTools.includes("working_context")
		? "If needed, use working_context on the `notes` block to keep scratch reminders available after compaction (project, user, and task blocks are updated automatically from reflections)."
		: "Keep any unresolved goals or decisions clear in your reply before compaction.";
	return `Amnesia: compaction is approaching. ${guidance} Continue the current task.`;
}

export function registerMemoryPressureHook(pi: ExtensionAPI, runtime: Runtime): void {
	pi.on("before_agent_start", (_event, ctx) => {
		runtime.ensureConfig(ctx.cwd);
		const ratio = runtime.config.memoryPressureRatio;
		if (runtime.config.passive || ratio === 0) return;
		const entries = ctx.sessionManager.getBranch() as Entry[];
		if (warnedSinceLastCompaction(entries)) return;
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

	pi.on("context", (event, ctx) => {
		const entries = ctx.sessionManager.getBranch() as Entry[];
		const messages = stripPreCompactionPressureWarnings(
			event.messages as Array<{ role?: unknown; customType?: unknown }>,
			entries,
		);
		return messages === event.messages ? undefined : { messages: messages as typeof event.messages };
	});
}
