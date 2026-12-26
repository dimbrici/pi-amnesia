import { applyArrivalPlan, indexArrivalPlans } from "../compression/arrival.js";
import {
	AMNESIA_OBSERVATIONS_RECORDED,
	compactionRangeStartIndex,
	type Entry,
	isSourceEntry,
	latestCoverageIndex,
} from "../session-ledger/index.js";
import { estimateEntryTokens, estimateStringTokens } from "../tokens.js";

/** The replacement a context_edit carries: null omits the target, otherwise its content replaces the target's. */
export type EditReplacement = { content: unknown } | null;

/**
 * The latest context_edit per target on the branch. Pi applies exactly this when it builds the
 * model context: edits are branch-relative and the latest one for a target wins.
 */
export function latestEdits(entries: Entry[]): Map<string, EditReplacement> {
	const edits = new Map<string, EditReplacement>();
	for (const entry of entries) {
		if (entry.type !== "context_edit") continue;
		const raw = entry as Entry & { targetId?: unknown; replacement?: unknown };
		if (typeof raw.targetId !== "string") continue;
		edits.set(raw.targetId, (raw.replacement ?? null) as EditReplacement);
	}
	return edits;
}

type ToolMessage = { role?: unknown; toolName?: unknown; content?: unknown; output?: unknown; command?: unknown };

function messageOf(entry: Entry): ToolMessage | undefined {
	return entry.type === "message" && entry.message && typeof entry.message === "object"
		? (entry.message as ToolMessage)
		: undefined;
}

function textOfContent(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter(
			(block): block is { type: "text"; text: string } => block?.type === "text" && typeof block.text === "string",
		)
		.map((block) => block.text)
		.join("\n");
}

/**
 * The output text of a tool result or user bash entry, as it is on disk, or undefined for any
 * other entry. This is what eviction hides and what recall by entry id returns.
 */
export function toolOutputOf(entry: Entry): { toolName: string; text: string } | undefined {
	const message = messageOf(entry);
	if (!message) return undefined;
	if (message.role === "toolResult") {
		return {
			toolName: typeof message.toolName === "string" ? message.toolName : "tool",
			text: textOfContent(message.content),
		};
	}
	if (message.role === "bashExecution" && typeof message.output === "string") {
		return { toolName: "bash", text: message.output };
	}
	return undefined;
}

/** Full original text of any message entry (any role), for recall by entry id. */
export function originalTextOf(entry: Entry): string | undefined {
	const output = toolOutputOf(entry);
	if (output) return output.text;
	const message = messageOf(entry);
	if (message) return textOfContent(message.content);
	if (entry.type === "custom_message") return textOfContent(entry.content);
	return undefined;
}

/** Tokens an entry contributes to model context once its latest edit is applied. */
export function editedEntryTokens(entry: Entry, edits: Map<string, EditReplacement>): number {
	if (!edits.has(entry.id)) return estimateEntryTokens(entry);
	const replacement = edits.get(entry.id);
	return replacement ? estimateStringTokens(textOfContent(replacement.content)) : 0;
}

function sumContextTokensInRange(entries: Entry[], start: number, end: number): number {
	if (end < start) return 0;
	const edits = latestEdits(entries);
	const plans = indexArrivalPlans(entries);
	let total = 0;
	for (let i = start; i <= end; i++) {
		const entry = entries[i];
		if (!isSourceEntry(entry)) continue;
		const message = messageOf(entry);
		if (edits.has(entry.id) || !message || message.role !== "toolResult") {
			total += editedEntryTokens(entry, edits);
			continue;
		}
		total += estimateEntryTokens({ ...entry, message: applyArrivalPlan({ ...message, role: "toolResult" }, plans) });
	}
	return total;
}

/**
 * Observed source tokens since the last compaction, counted after legacy context edits and
 * arrival compression. This is what the proactive compaction trigger measures when Pi's
 * automatic compaction backstops unobserved history.
 */
export function observedContextTokensSinceLastCompaction(entries: Entry[]): number {
	const start = compactionRangeStartIndex(entries);
	const coverageIndex = latestCoverageIndex(entries, AMNESIA_OBSERVATIONS_RECORDED);
	return sumContextTokensInRange(entries, start, coverageIndex);
}

/**
 * All source tokens since the last compaction, counted after legacy context edits and
 * arrival compression. Used when Pi's automatic compaction is disabled.
 */
export function contextTokensSinceLastCompaction(entries: Entry[]): number {
	return sumContextTokensInRange(entries, compactionRangeStartIndex(entries), entries.length - 1);
}
