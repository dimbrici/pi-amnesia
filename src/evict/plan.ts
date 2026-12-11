import {
	AMNESIA_OBSERVATIONS_RECORDED,
	compactionRangeStartIndex,
	type Entry,
	fullProjection,
	isSourceEntry,
	latestCoverageIndex,
	type Observation,
} from "../session-ledger/index.js";
import { estimateEntryTokens, estimateStringTokens } from "../tokens.js";
import { editedEntryTokens, latestEdits, toolOutputOf } from "./edits.js";
import { buildMarker, quotedObservationIds } from "./markers.js";

export type EvictionOptions = {
	/** Evict only when the in-context source is above this many estimated tokens (high watermark). */
	aboveTokens: number;
	/** Then evict down to this many (low watermark), so the prompt prefix changes in rare jumps. */
	targetTokens: number;
	/** Tool results smaller than this are never worth a marker. */
	minTokens: number;
	/** The newest user turns (from their user message on) are never touched. */
	protectTurns: number;
};

export type EvictionDraft = {
	type: "context_edit";
	targetId: string;
	replacement: { content: { type: "text"; text: string }[] };
};

export type EvictionPlan = {
	drafts: EvictionDraft[];
	/** Estimated in-context source tokens before and after the drafts apply. */
	beforeTokens: number;
	afterTokens: number;
	/** Why nothing was evicted, when drafts is empty. */
	reason?: "under-watermark" | "nothing-evictable";
};

function isUserMessage(entry: Entry): boolean {
	return entry.type === "message" && (entry.message as { role?: unknown } | undefined)?.role === "user";
}

/** Index of the first entry of the protected tail: the start of the `turns`-th newest user turn. */
function protectedFrom(entries: Entry[], turns: number): number {
	if (turns <= 0) return entries.length;
	let seen = 0;
	for (let i = entries.length - 1; i >= 0; i--) {
		if (isUserMessage(entries[i]) && ++seen === turns) return i;
	}
	return 0;
}

function observationsBySource(entries: Entry[]): Map<string, Observation[]> {
	const bySource = new Map<string, Observation[]>();
	for (const observation of fullProjection(entries).observations) {
		for (const sourceId of observation.sourceEntryIds) {
			const list = bySource.get(sourceId);
			if (list) list.push(observation);
			else bySource.set(sourceId, [observation]);
		}
	}
	return bySource;
}

function textOf(content: unknown): string {
	if (!Array.isArray(content)) return typeof content === "string" ? content : "";
	return content.map((block) => (typeof block?.text === "string" ? block.text : "")).join("\n");
}

type EditsMap = ReturnType<typeof latestEdits>;

function sumInContextSourceTokens(entries: Entry[], start: number, edits: EditsMap): number {
	let total = 0;
	for (let i = start; i < entries.length; i++) {
		if (isSourceEntry(entries[i])) total += editedEntryTokens(entries[i], edits);
	}
	return total;
}

function collectQuotedObservationIds(edits: EditsMap): Set<string> {
	const quoted = new Set<string>();
	for (const replacement of edits.values()) {
		if (!replacement) continue;
		for (const id of quotedObservationIds(textOf(replacement.content))) quoted.add(id);
	}
	return quoted;
}

function buildEvictionDraft(
	entry: Entry,
	bySource: ReadonlyMap<string, Observation[]>,
	quoted: Set<string>,
	minTokens: number,
): { draft: EvictionDraft; saved: number } | undefined {
	if ((entry.message as { role?: unknown } | undefined)?.role !== "toolResult") return undefined;
	const output = toolOutputOf(entry);
	if (!output) return undefined;
	const tokens = estimateEntryTokens(entry);
	if (tokens < minTokens) return undefined;
	const marker = buildMarker(
		{ entryId: entry.id, toolName: output.toolName, lines: output.text.split("\n").length, chars: output.text.length },
		bySource.get(entry.id) ?? [],
		quoted,
	);
	const saved = tokens - estimateStringTokens(marker);
	if (saved <= 0) return undefined;
	for (const id of quotedObservationIds(marker)) quoted.add(id);
	return {
		draft: { type: "context_edit", targetId: entry.id, replacement: { content: [{ type: "text", text: marker }] } },
		saved,
	};
}

/**
 * Chooses tool results to evict, MemGPT style: when the context is over the high watermark, the
 * oldest large tool outputs that the observer has already covered are replaced, oldest first,
 * by a marker carrying their observations and the entry id to recall them by, until the
 * context is at the low watermark.
 *
 * Only tool results are evicted: an assistant entry's replacement would drop its tool calls and
 * orphan their results, and pi's context_edit does not target user bash entries. An entry is
 * evictable only behind the observation coverage marker, so whatever it showed already lives in
 * an observation, and only when no edit targets it yet, so a decision once made is never
 * revisited. Pure: reads the branch, returns drafts for pi to append.
 */
export function planEvictions(entries: Entry[], options: EvictionOptions): EvictionPlan {
	const start = compactionRangeStartIndex(entries);
	const edits = latestEdits(entries);
	const beforeTokens = sumInContextSourceTokens(entries, start, edits);
	if (beforeTokens <= options.aboveTokens) {
		return { drafts: [], beforeTokens, afterTokens: beforeTokens, reason: "under-watermark" };
	}

	const limit = Math.min(
		latestCoverageIndex(entries, AMNESIA_OBSERVATIONS_RECORDED) + 1,
		protectedFrom(entries, options.protectTurns),
	);
	const bySource = observationsBySource(entries);
	const quoted = collectQuotedObservationIds(edits);
	const drafts: EvictionDraft[] = [];
	let total = beforeTokens;

	for (let i = start; i < limit && total > options.targetTokens; i++) {
		const entry = entries[i];
		if (edits.has(entry.id)) continue;
		const planned = buildEvictionDraft(entry, bySource, quoted, options.minTokens);
		if (!planned) continue;
		drafts.push(planned.draft);
		total -= planned.saved;
	}
	return drafts.length > 0
		? { drafts, beforeTokens, afterTokens: total }
		: { drafts, beforeTokens, afterTokens: total, reason: "nothing-evictable" };
}
