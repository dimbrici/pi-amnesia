import { originalTextOf } from "../evict/edits.js";
import { normalizeId, retrieve, selectText } from "../guard/retrieve.js";
import type { Store } from "../guard/store.js";
import type { Entry } from "../session-ledger/index.js";

/** pi session entry id: what an eviction marker names. */
export const ENTRY_ID_PATTERN = /^[a-f0-9]{8}$/;
/** Context-guard id: the first 10 hex chars of the original text's sha1. */
export const GUARD_ID_PATTERN = /^[a-f0-9]{10}$/;

export type TextRecallParams = { id: string; lines?: string; grep?: string; offset?: number };

function* stringsIn(value: unknown): Generator<string> {
	if (typeof value === "string") yield value;
	else if (Array.isArray(value)) for (const v of value) yield* stringsIn(v);
	else if (value && typeof value === "object") for (const v of Object.values(value)) yield* stringsIn(v);
}

function* blockTexts(content: unknown): Generator<string> {
	if (typeof content === "string") yield content;
	if (!Array.isArray(content)) return;
	for (const block of content) {
		if (typeof block?.text === "string") yield block.text;
		if (block?.type === "toolCall" && block.arguments !== undefined) yield* stringsIn(block.arguments);
	}
}

/**
 * Every text a guard cut can come from, on disk: message text blocks, bash output, tool-call
 * argument strings, custom messages (relays) and compaction and branch summaries. Lets a guard id
 * resolve after a reload, when the in-memory store no longer has the original.
 */
export function* branchTexts(entries: Entry[]): Generator<string> {
	for (const entry of entries) {
		if (entry.type === "compaction" || entry.type === "branch_summary") {
			if (typeof entry.summary === "string") yield entry.summary;
			continue;
		}
		if (entry.type === "custom_message") {
			yield* blockTexts(entry.content);
			continue;
		}
		if (entry.type === "context_edit") {
			// The text pi sends after an edit (e.g. an eviction marker) is what a guard cut can hide.
			const replacement = (entry as { replacement?: { content?: unknown } }).replacement;
			yield* blockTexts(replacement?.content);
			continue;
		}
		if (entry.type !== "message" || !entry.message || typeof entry.message !== "object") continue;
		const message = entry.message as { content?: unknown; output?: unknown };
		yield* blockTexts(message.content);
		if (typeof message.output === "string") yield message.output;
	}
}

/**
 * Recall for the two text ids: an entry id from an eviction marker returns that entry's original
 * output from the session file, a guard id returns the text a request-time cut hid. Both take
 * lines, grep and offset, so a long original can be read in parts.
 */
export function recallText(params: TextRecallParams, entries: Entry[], store: Store): string {
	const id = normalizeId(params.id);
	if (GUARD_ID_PATTERN.test(id)) return retrieve({ ...params, id }, store, () => branchTexts(entries));
	if (!ENTRY_ID_PATTERN.test(id)) {
		return `recall: ${id} is not a memory id (12 hex chars), a context id (10) or an entry id (8)`;
	}
	const entry = entries.find((candidate) => candidate.id === id);
	if (!entry) return `recall: no entry ${id} on the current branch`;
	const original = originalTextOf(entry);
	if (original === undefined || original.length === 0) return `recall: entry ${id} has no text to return`;
	return selectText(original, params);
}
