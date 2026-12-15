// @ts-nocheck -- ported untyped from yet-another-harness PR #16 (context-guard); behaviour is pinned by tests/guard-*.test.ts. Typing it is a follow-up.
/** Serves text that compressed out of older messages back to the model (recall). */
import { hashId } from "./store.js";

export const RETRIEVE_MAX_CHARS = 20_000;
const CONTEXT = 3;
/** "120-200", "120" (one line), "120-" (to the end). Negative starts parse and are rejected later. */
const LINES_RE = /^\s*(-?\d+)\s*(-\s*(\d+)?\s*)?$/;

/** Ids arrive as typed by the model: "id=" prefix, stray spaces and capitals are tolerated. */
export function normalizeId(id) {
	const trimmed = String(id ?? "")
		.trim()
		.toLowerCase();
	return trimmed.startsWith("id=") ? trimmed.slice(3).trim() : trimmed;
}

export function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function makeRegExp(grep) {
	try {
		return new RegExp(grep, "i");
	} catch {
		return new RegExp(escapeRegExp(grep), "i");
	}
}

/** Lines of `all` (1-based numbering) from the inclusive range, or an error message. */
function sliceLines(all, lines) {
	const m = LINES_RE.exec(lines);
	if (!m) return `recall: lines must look like "120-200", "120" or "120-", got "${lines}"`;
	const start = Number(m[1]);
	if (start < 1) return "recall: lines start at 1";
	const end = m[2] === undefined ? start : m[3] === undefined ? all.length : Number(m[3]);
	if (end < start) return `recall: lines ${lines}: end before start`;
	const picked = [];
	for (let n = start; n <= Math.min(end, all.length); n++) picked.push({ n, text: all[n - 1] });
	return picked;
}

/** Matching lines plus CONTEXT lines around each, with "…" between non-adjacent groups. */
function grepLines(picked, pattern) {
	const hits = [];
	picked.forEach((line, k) => {
		if (pattern.test(line.text)) hits.push(k);
	});
	if (hits.length === 0) return null;
	const groups = [];
	for (const k of hits) {
		const from = Math.max(0, k - CONTEXT);
		const to = Math.min(picked.length - 1, k + CONTEXT);
		const last = groups[groups.length - 1];
		if (last && from <= last[1] + 1) last[1] = Math.max(last[1], to);
		else groups.push([from, to]);
	}
	const out = [];
	groups.forEach(([from, to], g) => {
		if (g > 0) out.push("…");
		for (let k = from; k <= to; k++) out.push(`L${picked[k].n}: ${picked[k].text}`);
	});
	return out;
}

/**
 * One page of the selected text. The trailer tells the model to repeat the same lines and grep
 * with the next offset, so the next page is the same selection, not the whole original.
 */
function page(text, offset, { lines, grep }) {
	const end = offset + RETRIEVE_MAX_CHARS;
	const remaining = text.length - end;
	const chunk = text.slice(offset, end);
	if (remaining <= 0) return chunk;
	const same = `the same id${lines !== undefined ? `, lines="${lines}"` : ""}${grep !== undefined ? `, grep="${grep}"` : ""}`;
	return `${chunk}\n[… ${remaining} more chars; call recall again with ${same} and offset=${end}]`;
}

export function retrieve({ id, lines, grep, offset } = {}, store, branchTexts) {
	const key = normalizeId(id);
	let original = store.original(key);
	if (original === undefined) {
		for (const t of branchTexts()) {
			if (typeof t === "string" && hashId(t) === key) {
				original = t;
				break;
			}
		}
	}
	if (original === undefined) return `recall: id ${key} not found (the session may have changed)`;
	const result = selectText(original, { lines, grep, offset });
	if (!result.startsWith("recall: ")) store.retrievals += 1;
	return result;
}

/**
 * The lines of `original` that `lines` selects (all of them when absent), narrowed by `grep` when given.
 * Returns { text } with the selected text, or { error } with the recall message for a bad selection.
 */
function selectSpan(original, lines, grep) {
	const all = original.split("\n");
	let picked = all.map((t, k) => ({ n: k + 1, text: t }));
	if (lines !== undefined) {
		const sliced = sliceLines(all, lines);
		if (typeof sliced === "string") return { error: sliced };
		if (sliced.length === 0) return { error: `recall: lines ${lines} are outside 1-${all.length}` };
		picked = sliced;
	}
	if (grep === undefined) return { text: picked.map((l) => `L${l.n}: ${l.text}`).join("\n") };
	const hits = grepLines(picked, makeRegExp(grep));
	if (hits === null) return { error: `recall: no line matches ${grep}` };
	return { text: hits.join("\n") };
}

/**
 * The part of `original` that lines, grep and offset select, as one page with a trailer naming the
 * next offset, or a "recall: …" message when the selection is invalid or empty.
 */
export function selectText(original, { lines, grep, offset } = {}) {
	const start = offset ?? 0;
	if (!Number.isInteger(start) || start < 0) return `recall: offset must be a whole number, 0 or more, got ${start}`;

	const selection = lines === undefined && grep === undefined ? { text: original } : selectSpan(original, lines, grep);
	if (selection.error !== undefined) return selection.error;
	const { text } = selection;
	if (text.length === 0) return "recall: the selected text is empty";
	if (start >= text.length) return `recall: offset ${start} is at or past the end (${text.length} chars)`;
	return page(text, start, { lines, grep });
}
