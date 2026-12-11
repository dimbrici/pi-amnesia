// @ts-nocheck -- ported untyped from yet-another-harness PR #16 (context-guard); behaviour is pinned by tests/guard-*.test.ts. Typing it is a follow-up.
/**
 * Pure logic for the request-size guard.
 *
 * api.commandcode.ai answers `read ECONNRESET` to every request whose body is about
 * 280 KB or more, however often it is retried, so an agent whose context grows past that
 * (long tool outputs) dies on a retry loop. This shrinks the oldest large text before
 * the request is sent. Messages are never removed or reordered, so every tool call keeps
 * its result. The session file is never modified.
 *
 * User messages and summaries are cut only as far as needed (budget passes, below): whole
 * lines, a reversible id in the marker, and the same cut again on later requests, so the
 * prompt prefix stays stable. Old observational-memory reflections go first.
 */
import { hashId } from "./store.js";

export const DEFAULT_TARGET_CHARS = 150_000;
/** Newest messages left untouched: the model needs its latest turn and tool results intact. */
export const PROTECTED_TAIL = 6;
/** Text blocks shorter than this are never worth trimming. */
export const MIN_TRIM_CHARS = 1_500;

/**
 * Fields pi keeps on a message for the UI and accounting, never sent to the model. Counting
 * them overstated a 724-message session by about 300K chars (usage, responseId, details).
 */
const UNSENT_KEYS = new Set([
	"details",
	"usage",
	"responseId",
	"timestamp",
	"model",
	"api",
	"provider",
	"stopReason",
	"errorMessage",
]);

/** Drops UNSENT_KEYS from a message's own top level only: the same names inside content (tool arguments) are sent. */
function sentPart(message) {
	if (!message || typeof message !== "object" || Array.isArray(message)) return message;
	const out = {};
	for (const [k, v] of Object.entries(message)) if (!UNSENT_KEYS.has(k)) out[k] = v;
	return out;
}

/** Size of what the model receives, as the guard counts it: a message or a list of messages. */
export const requestSize = (value) =>
	JSON.stringify(Array.isArray(value) ? value.map(sentPart) : sentPart(value)).length;
const size = requestSize;

/** Placeholder that keeps an assistant message non-empty after its reasoning is removed. */
export const REASONING_TRIMMED = "[earlier reasoning trimmed to fit the request size limit]";

export function resolveTarget(raw) {
	if (raw === undefined || String(raw).trim() === "") return DEFAULT_TARGET_CHARS;
	const n = Number(raw);
	return Number.isFinite(n) && n >= 0 ? n : DEFAULT_TARGET_CHARS;
}

/**
 * Says plainly that the cut was made by the client, so the model does not treat the gap as
 * something the user or a tool left out.
 */
const MARKER_PRE = "[... ";
const MARKER_POST =
	" chars hidden here by a client-side trim to fit the request size limit; the full text is still in the session. Re-read the source or ask if you need it ...]";

export function trimMarker(chars) {
	return `${MARKER_PRE}${chars}${MARKER_POST}`;
}

const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Matches the marker written by trimMarker, with its hidden count captured. */
const MARKER_RE = new RegExp(`\\n${escapeRegExp(MARKER_PRE)}(\\d+)${escapeRegExp(MARKER_POST)}\\n`);

/**
 * Keeps `keep` chars of `text` (70% head, 30% tail) around one marker. Text that already holds
 * a marker from an earlier, larger trim is re-cut around that marker, so the result still has a
 * single marker whose count covers everything hidden so far.
 */
function trimText(text, keep) {
	const found = MARKER_RE.exec(text);
	const head = found ? text.slice(0, found.index) : "";
	const tail = found ? text.slice(found.index + found[0].length) : "";
	const visible = found ? head.length + tail.length : text.length;
	if (visible <= keep + 200) return text;
	const headKeep = Math.ceil(keep * 0.7);
	const tailKeep = keep - headKeep;
	if (!found) {
		return `${text.slice(0, headKeep)}\n${trimMarker(text.length - keep)}\n${text.slice(text.length - tailKeep)}`;
	}
	const prevHidden = Number(found[1]);
	const newHead = head.slice(0, headKeep);
	const newTail = tail.slice(Math.max(0, tail.length - tailKeep));
	const removed = visible - newHead.length - newTail.length;
	return `${newHead}\n${trimMarker(prevHidden + removed)}\n${newTail}`;
}

/** A text block, trimmed when it is long enough to be worth it. */
function trimTextBlock(block, keep) {
	return trimField(block, "text", keep);
}

/** A thinking block, trimmed like text, unless it is signed. */
function trimThinkingBlock(block, keep) {
	// Providers may verify a thinking signature, so leave signed thinking alone.
	if (block.thinkingSignature || block.signature) return block;
	return trimField(block, "thinking", keep);
}

/** Block kind to the function that trims it. Other kinds are never trimmed. */
const BLOCK_TRIMMERS = new Map([
	["text", trimTextBlock],
	["thinking", trimThinkingBlock],
]);

function trimBlock(block, keep) {
	const trimmer = BLOCK_TRIMMERS.get(block?.type);
	return trimmer ? trimmer(block, keep) : block;
}

/**
 * Last resort for an old assistant turn: drop reasoning blocks. Tool-call arguments are never
 * rewritten: a model copies a marker in them as a real command or file body.
 */
function dropReasoning(message) {
	if (message.role !== "assistant" || !Array.isArray(message.content)) return message;
	let changed = false;
	let content = message.content.flatMap((block) => {
		if (block?.type === "thinking") {
			changed = true;
			return [];
		}
		return [block];
	});
	if (!changed) return message;
	if (content.length === 0) content = [{ type: "text", text: REASONING_TRIMMED }];
	return { ...message, content };
}

/** Roles whose text lives in a plain string field rather than in `content`. */
const TEXT_FIELD = new Map([
	["bashExecution", "output"],
	["compactionSummary", "summary"],
	["branchSummary", "summary"],
]);

/** A string field of the message (output or summary), trimmed when it is long enough. */
function trimField(message, field, keep) {
	const text = message[field];
	if (typeof text !== "string" || text.length < MIN_TRIM_CHARS) return message;
	const next = trimText(text, keep);
	return next === text ? message : { ...message, [field]: next };
}

/** A string content (tool result or assistant text): re-cut whenever it is long enough. */
function trimStringContent(message, keep) {
	return message.content.length >= MIN_TRIM_CHARS ? { ...message, content: trimText(message.content, keep) } : message;
}

/** Array content: every block is trimmed, and the message is copied only when a block changed. */
function trimBlocks(message, keep) {
	let changed = false;
	const content = message.content.map((block) => {
		const next = trimBlock(block, keep);
		if (next !== block) changed = true;
		return next;
	});
	return changed ? { ...message, content } : message;
}

function trimMessage(message, keep) {
	const field = TEXT_FIELD.get(message.role);
	if (field) return trimField(message, field, keep);
	if (typeof message.content === "string") return trimStringContent(message, keep);
	if (!Array.isArray(message.content)) return message;
	return trimBlocks(message, keep);
}

/** Output of commands and tools: bulky, and the model can run the tool again. */
const TOOL_OUTPUT_ROLES = new Set(["toolResult", "bashExecution"]);
export const isToolOutput = (m) => TOOL_OUTPUT_ROLES.has(m?.role);
const isAssistant = (m) => m?.role === "assistant";
const SUMMARY_ROLES = new Set(["compactionSummary", "branchSummary"]);
const isSummary = (m) => SUMMARY_ROLES.has(m?.role);
/**
 * Everything else (user, custom relays, unknown roles) carries decisions or memory the model
 * cannot get back, so it is cut only as a last resort.
 */
const isUser = (m) => !isToolOutput(m) && !isAssistant(m) && !isSummary(m);

/**
 * Trim passes, cheapest loss first. Old tool output goes before the assistant's own words,
 * reasoning before final assistant text, the user's messages only as a last resort because
 * they carry decisions the model cannot recover, and summaries last of all.
 */
const PASSES = [
	{ applies: isToolOutput, keep: 4_000, trim: trimMessage },
	{ applies: isToolOutput, keep: 1_500, trim: trimMessage },
	{ applies: isToolOutput, keep: 600, trim: trimMessage },
	{ applies: isAssistant, keep: 4_000, trim: trimMessage },
	{ applies: isAssistant, keep: 600, trim: dropReasoning },
	{ applies: isAssistant, keep: 1_500, trim: trimMessage },
	{ applies: isAssistant, keep: 600, trim: trimMessage },
];

/** Share of the target that budget passes cut down to: a bit more than needed, so the cut holds for many turns. */
const BAND = 0.7;
/** A budget cut never keeps less than this many chars of the text. */
const MIN_KEEP = 2_000;
/** Room kept free for the cut marker, so a cut of `need` chars removes at least `need`. */
const MARKER_ROOM = 200;
const HEAD_SHARE = 0.7;
const REFLECTION_LINE = /^\[[0-9a-f]{12}\] /;
const REFLECTIONS_HEADER = "## Reflections";

/** Marker for a cut that drops whole lines (or characters of one line). */
function cutMarker(lines, chars, id) {
	return `[… ${lines} lines, ${chars} chars hidden; search them with recall id=${id} grep="<word>" or lines="a-b"]`;
}

/** Marker for reflections dropped from the "## Reflections" section. */
function reflectionsMarker(count, id) {
	return `[${count} older reflections hidden; they may hold facts, decisions or codes you need. Search them with recall id=${id} grep="<word>" before saying something is unknown]`;
}

/** Keeps head and tail characters around one marker, cut at character positions (no line breaks to use). */
function charCut(text, kept, id) {
	const headLen = Math.floor(kept * HEAD_SHARE);
	const tailLen = kept - headLen;
	const hidden = text.slice(headLen, text.length - tailLen);
	return `${text.slice(0, headLen)}\n${cutMarker(hidden.split("\n").length, hidden.length, id)}\n${text.slice(text.length - tailLen)}`;
}

/** Chars to keep when cutting `need` chars off a text of `length` chars. */
function keptFor(length, need) {
	return Math.max(MIN_KEEP, length - need - MARKER_ROOM);
}

/**
 * Removes at least `need` chars from `text` by dropping whole lines from the middle (about 70%
 * of what is kept comes from the head, 30% from the tail) and putting one marker in their
 * place. Every other line of the result is an exact line of the input. A text with no usable
 * line breaks is cut by characters instead. Returns `text` itself when nothing can be cut.
 */
export function cutLines(text, need, id) {
	const cut = cutLinesRaw(text, need, id);
	return cut.length < text.length ? cut : text;
}

/** How many leading lines fit in `budget` chars (each line counts its newline). */
function headLineCount(lines, budget) {
	let n = 0;
	let len = 0;
	while (n < lines.length && len + lines[n].length + 1 <= budget) len += lines[n++].length + 1;
	return n;
}

/** How many trailing lines fit in `budget` chars, never reaching into the `headN` lines already kept. */
function tailLineCount(lines, headN, budget) {
	let n = 0;
	let len = 0;
	while (n < lines.length - headN && len + lines[lines.length - 1 - n].length + 1 <= budget) {
		len += lines[lines.length - 1 - n].length + 1;
		n++;
	}
	return n;
}

function cutLinesRaw(text, need, id) {
	if (!(need > 0)) return text;
	const kept = keptFor(text.length, need);
	if (kept >= text.length) return text;
	const lines = text.split("\n");
	const headBudget = Math.floor(kept * HEAD_SHARE);
	const headN = headLineCount(lines, headBudget);
	const tailN = tailLineCount(lines, headN, kept - headBudget);
	if (headN === 0 && tailN === 0) return charCut(text, kept, id);
	const hiddenN = lines.length - headN - tailN;
	if (hiddenN <= 0) return charCut(text, kept, id);
	const hidden = lines.slice(headN, lines.length - tailN).join("\n");
	const marker = cutMarker(hiddenN, hidden.length, id);
	return [...lines.slice(0, headN), marker, ...lines.slice(lines.length - tailN)].join("\n");
}

/**
 * Where the reflections of the "## Reflections" section are: the index of the first reflection line,
 * and the indices of all of them. Null when the header is missing or fewer than two reflections exist.
 */
function findReflections(lines) {
	const header = lines.indexOf(REFLECTIONS_HEADER);
	if (header < 0) return null;
	let end = header + 1;
	while (end < lines.length && !lines[end].startsWith("## ")) end++;
	let first = header + 1;
	if (first < end && lines[first].startsWith("(")) first++;
	const reflections = [];
	for (let k = first; k < end; k++) if (REFLECTION_LINE.test(lines[k])) reflections.push(k);
	return reflections.length < 2 ? null : { first, reflections };
}

/**
 * Drops the oldest reflections one at a time, always keeping the newest. Stops as soon as the
 * chars removed, net of the marker that replaces them, reach `need`.
 */
function dropOldestReflections(lines, reflections, need, id) {
	let dropped = 0;
	let removed = 0;
	while (dropped < reflections.length - 1) {
		removed += lines[reflections[dropped]].length + 1;
		dropped++;
		if (removed - reflectionsMarker(dropped, id).length - 1 >= need) return { dropped, removed, enough: true };
	}
	return { dropped, removed, enough: false };
}

/** The lines without the `gone` reflection lines, with `marker` put in front of the section at `first`. */
function withReflectionMarker(lines, first, gone, marker) {
	const removed = new Set(gone);
	const out = [];
	lines.forEach((line, k) => {
		if (k === first) out.push(marker);
		if (!removed.has(k)) out.push(line);
	});
	return out.join("\n");
}

/**
 * Cuts an observational-memory summary: the oldest reflection lines go first, one marker line
 * takes their place right after the "## Reflections" header (after an optional note line that
 * starts with "("), and the newest reflection stays. The header, the instructions and the whole
 * "## Observations" section are not touched. When dropping every reflection but the newest is
 * still not enough, cutLines takes the rest. Text without at least two reflection lines is
 * handed to cutLines.
 */
export function cutOmSummary(text, need, id) {
	const cut = cutOmSummaryRaw(text, need, id);
	return cut.length < text.length ? cut : text;
}

function cutOmSummaryRaw(text, need, id) {
	if (!(need > 0)) return text;
	const lines = text.split("\n");
	const found = findReflections(lines);
	if (!found) return cutLines(text, need, id);
	const { dropped, removed, enough } = dropOldestReflections(lines, found.reflections, need, id);
	const marker = reflectionsMarker(dropped, id);
	const result = withReflectionMarker(lines, found.first, found.reflections.slice(0, dropped), marker);
	if (enough) return result;
	const saved = removed - marker.length - 1;
	return cutLines(result, need - saved, id);
}

/**
 * The text a budget cut may shorten, and the function that puts a new text back into the message:
 * the summary of a summary, the content string of a user message, or the largest text block of its
 * content array. Null when the message has no such text.
 */
function cutTarget(message) {
	if (isSummary(message)) return { text: message.summary, withText: (t) => ({ ...message, summary: t }) };
	if (typeof message.content === "string")
		return { text: message.content, withText: (t) => ({ ...message, content: t }) };
	if (Array.isArray(message.content)) return largestTextBlock(message);
	return null;
}

/** The largest text block of a content array (the first one of equal length), or null when it has none. */
function largestTextBlock(message) {
	let best = -1;
	message.content.forEach((b, k) => {
		if (
			b?.type === "text" &&
			typeof b.text === "string" &&
			(best < 0 || b.text.length > message.content[best].text.length)
		)
			best = k;
	});
	if (best < 0) return null;
	return {
		text: message.content[best].text,
		withText: (t) => ({ ...message, content: message.content.map((b, k) => (k === best ? { ...b, text: t } : b)) }),
	};
}

/**
 * The cut this text got on an earlier call, re-applied when it still fits the target. Null when there
 * is no such cut, or when it would overflow the target.
 */
function stickyCut(store, id, text, message, withText, total, targetChars) {
	const sticky = store?.form("trim", id);
	if (!sticky) return null;
	const candidate = withText(sticky.compressed);
	if (total - size(message) + size(candidate) > targetChars) return null;
	store.remember("trim", text, sticky.compressed); // re-inserts the original as newest, so it outlives newer ones
	return candidate;
}

/**
 * Cuts `need` chars from the text of a message: the summary field of a summary, or the largest
 * text block (or the content string) of a user message. Returns the message itself when there is
 * nothing to cut.
 */
function budgetCut(message, need, store, total, targetChars) {
	const target = cutTarget(message);
	if (!target || typeof target.text !== "string" || target.text.length < MIN_TRIM_CHARS) return message;
	const { text, withText } = target;
	const id = hashId(text);
	const reused = stickyCut(store, id, text, message, withText, total, targetChars);
	if (reused) return reused;
	const cut = isSummary(message) ? cutOmSummary(text, need, id) : cutLines(text, need, id);
	if (cut.length >= text.length) return message;
	store?.remember("trim", text, cut);
	return withText(cut);
}

/** Puts `next` at out[i] and returns the total size after the change. */
function replaceAt(out, i, next, total) {
	const delta = size(next) - size(out[i]);
	out[i] = next;
	return total + delta;
}

/** Runs the trim PASSES in order over the messages before `limit`, until the total fits. Returns the total. */
function runTrimPasses(out, limit, total, targetChars, pinned) {
	for (const pass of PASSES) {
		for (let i = 0; i < limit && total > targetChars; i++) {
			if (!pass.applies(out[i]) || pinned(out[i], i)) continue;
			const next = pass.trim(out[i], pass.keep);
			if (next === out[i]) continue;
			total = replaceAt(out, i, next, total);
		}
		if (total <= targetChars) break;
	}
	return total;
}

/** Budget cuts for user messages, then for summaries, oldest first, down to BAND of the target. */
function runBudgetCuts(out, limit, total, targetChars, store) {
	const goal = BAND * targetChars;
	for (const applies of [isUser, isSummary]) {
		for (let i = 0; i < limit && total > targetChars; i++) {
			if (!applies(out[i])) continue;
			const next = budgetCut(out[i], total - goal, store, total, targetChars);
			if (next === out[i]) continue;
			total = replaceAt(out, i, next, total);
		}
	}
}

/**
 * Returns `messages` unchanged when they already fit `targetChars`, otherwise a copy shrunk
 * (see PASSES, then the budget passes for user messages and summaries), oldest message first
 * within each pass, outside the protected tail, until it fits or nothing is left to trim.
 * Messages are never removed or reordered. `store`, when given, keeps each cut so it can be
 * retrieved and re-applied on later calls. `pinned(message, index)` names messages that no pass
 * may touch (see guard.ts).
 */
export function guardMessages(messages, targetChars = DEFAULT_TARGET_CHARS, store, pinned = () => false) {
	if (!Number.isFinite(targetChars) || targetChars <= 0) return messages;
	let total = size(messages);
	if (total <= targetChars) return messages;
	const out = messages.slice();
	const limit = Math.max(0, out.length - PROTECTED_TAIL);
	total = runTrimPasses(out, limit, total, targetChars, pinned);
	runBudgetCuts(out, limit, total, targetChars, store);
	return out;
}
