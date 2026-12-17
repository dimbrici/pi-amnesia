import { arrivalPlans } from "../compression/arrival.js";
import { originalTextOf } from "../evict/edits.js";
import { escapeRegExp, normalizeId, retrieve, selectText } from "../guard/retrieve.js";
import type { Store } from "../guard/store.js";
import { type Entry, isAmnesiaInternalMessage } from "../session-ledger/index.js";

/** pi session entry id: what an eviction marker names. */
export const ENTRY_ID_PATTERN = /^[a-f0-9]{8}$/;
/** Context-guard id: the first 10 hex chars of the original text's sha1. */
export const GUARD_ID_PATTERN = /^[a-f0-9]{10}$/;
export const RECALL_TOOL_NAME = "recall";
export const MAX_RECALL_QUERY_LENGTH = 200;
const MAX_SEARCH_RESULTS = 10;
const MAX_EXCERPT_LENGTH = 240;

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
	for (const plan of arrivalPlans(entries)) {
		for (const block of plan.blocks) yield block.text;
	}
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

function searchableText(entry: Entry): string | undefined {
	if (!ENTRY_ID_PATTERN.test(entry.id)) return undefined;
	if (isAmnesiaInternalMessage(entry)) return undefined;
	const message = entry.message as { role?: string; toolName?: string } | undefined;
	if (message?.role === "system" || message?.toolName === RECALL_TOOL_NAME) return undefined;
	// Use the same text as entry-id recall so returned line numbers open the excerpt's source.
	return originalTextOf(entry);
}

function matchingLine(text: string, matchIndex: number): string {
	const lineStart = text.lastIndexOf("\n", matchIndex) + 1;
	const newline = text.indexOf("\n", matchIndex);
	const lineEnd = newline === -1 ? text.length : newline;
	const excerptStart = Math.max(lineStart, matchIndex - 40);
	const excerptEnd = Math.min(lineEnd, excerptStart + MAX_EXCERPT_LENGTH);
	const lineNumber = text.slice(0, lineStart).split("\n").length;
	const before = excerptStart > lineStart ? "…" : "";
	const after = excerptEnd === lineEnd ? "" : "…";
	return `L${lineNumber}: ${before}${text.slice(excerptStart, excerptEnd).trimEnd()}${after}`;
}

export function searchRecallText(query: string, entries: readonly Entry[]): string {
	const term = query.trim();
	if (!term || term.length > MAX_RECALL_QUERY_LENGTH || /[\r\n\u2028\u2029]/u.test(term)) {
		return `recall: query must be a non-empty single line of at most ${MAX_RECALL_QUERY_LENGTH} characters`;
	}

	const pattern = new RegExp(escapeRegExp(term), "iu");
	const rows: string[] = [];
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index];
		const text = searchableText(entry);
		if (!text) continue;
		const match = pattern.exec(text);
		if (!match) continue;
		if (rows.length === MAX_SEARCH_RESULTS) {
			rows.push("More entries matched. Narrow the query to find older results.");
			break;
		}
		rows.push(`[${entry.id}] ${matchingLine(text, match.index)}`);
	}

	if (rows.length === 0) return "recall: no matching text on the current branch";
	return ["Session matches (newest entries first). Use recall with an id and lines to read more.", ...rows].join("\n");
}
