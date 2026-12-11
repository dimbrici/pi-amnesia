// @ts-nocheck -- ported untyped from yet-another-harness PR #16 (context-guard); behaviour is pinned by tests/guard-*.test.ts. Typing it is a follow-up.
/**
 * Reversible compression of the outgoing request. Old tool output is replaced by a short
 * summary plus a marker that names an id; recall returns the original by that id.
 * Pure apart from the store passed in. Messages are never removed, reordered or mutated.
 */
import { createHash } from "node:crypto";
import { COMPRESSORS } from "./compress/index.js";
import { route } from "./router.js";
import { hashId } from "./store.js";
import { guardMessages, isToolOutput, PROTECTED_TAIL, REASONING_TRIMMED, requestSize } from "./trim.js";

/** Texts shorter than this are never compressed. */
export const MIN_COMPRESS_CHARS = 2_000;
/** Tool output longer than this is collapsed to a marker. */
export const COLLAPSE_MIN_CHARS = 300;
const HEAD_TAIL_BUDGET = 1_500;
/** Phases A and A2 stop once the request is at or below this share of the target. */
const BAND = 0.7;
/** A compressed text must come out under this share of its original length. */
const KEEP_RATIO = 0.8;
/**
 * Above this size a turn is cut again (see guard). The provider drops connections for bodies of
 * about 280 KB; the system prompt, the tool definitions and multi-byte UTF-8 take the rest of the
 * room, so the limit on the message text sits well under that.
 */
export const HARD_LIMIT_CHARS = 190_000;

export { requestSize };

const lineCount = (text) => text.split("\n").length;

export function marker(id, kind, lineCountValue) {
	return `\n[compressed ${kind}: ${lineCountValue} lines → summary · full text: recall id=${id}]`;
}

function headTail(text) {
	const head = Math.floor(HEAD_TAIL_BUDGET * 0.7);
	const tail = HEAD_TAIL_BUDGET - head;
	return `${text.slice(0, head)}\n[…]\n${text.slice(text.length - tail)}`;
}

const fitsKeepRatio = (result, text) => result.length < KEEP_RATIO * text.length;

/** The kind-specific compressor's result with its marker, or undefined when that compressor does not apply. */
function kindSummary(text, id, kind, compressors) {
	if (kind === "plain") return undefined;
	const body = compressors[kind](text);
	return body === text ? undefined : body + marker(id, kind, lineCount(text));
}

/**
 * Compresses one text. The kind-specific compressor is tried first; when it does nothing
 * useful, the head and tail of the text are kept instead, so nothing is cut without a marker.
 */
export function compressText(text, toolName, store, compressors = COMPRESSORS) {
	if (typeof text !== "string" || store.isForm("out", text)) return text;
	const id = hashId(text);
	const applied = store.form("out", id);
	if (applied) return applied.compressed;
	if (text.length < MIN_COMPRESS_CHARS) return text;
	let result = kindSummary(text, id, route(text, toolName), compressors);
	if (result === undefined || !fitsKeepRatio(result, text))
		result = headTail(text) + marker(id, "plain", lineCount(text));
	if (!fitsKeepRatio(result, text)) return text;
	store.remember("out", text, result);
	return result;
}

/** Applies `rewrite` to a tool-result block: text blocks only, every other block comes back as it is. */
function rewriteTextBlock(block, rewrite, toolName) {
	if (block?.type !== "text" || typeof block.text !== "string") return block;
	const next = rewrite(block.text, toolName);
	return next === block.text ? block : { ...block, text: next };
}

function rewriteToolResult(message, rewrite) {
	if (!Array.isArray(message.content)) return message;
	let changed = false;
	const content = message.content.map((block) => {
		const next = rewriteTextBlock(block, rewrite, message.toolName);
		if (next !== block) changed = true;
		return next;
	});
	return changed ? { ...message, content } : message;
}

function rewriteBashOutput(message, rewrite) {
	if (typeof message.output !== "string") return message;
	const output = rewrite(message.output, "bash");
	return output === message.output ? message : { ...message, output };
}

/** Rewriter per role. Only tool output is rewritten; every other role comes back as it is. */
const REWRITERS = new Map([
	["toolResult", rewriteToolResult],
	["bashExecution", rewriteBashOutput],
]);

/**
 * Applies `rewrite` to each tool-output text (toolResult text blocks, bashExecution output). Returns
 * the same message when nothing changed. Tool-call arguments are never rewritten: models copy
 * the markers as real commands or file bodies, so an argument must stay exactly as the model wrote it.
 */
function rewriteMessage(message, rewrite) {
	const handler = REWRITERS.get(message?.role);
	return handler ? handler(message, rewrite) : message;
}

/**
 * Messages the model must get back exactly as they were: every tool output after the last
 * assistant message (the results of its latest step, including a parallel call and any steering or
 * relay message that arrived before its next call), and every recall result, wherever it
 * is. No stage cuts them, sticky forms included. A tool result always follows the assistant call
 * that made it, so with no assistant message in the list nothing is pinned by the first rule.
 * A recall result is pinned only in the current turn (at or after turnStart, or the
 * whole list when there is no turn start); in an earlier finished turn it is ordinary tool output
 * again, so retrievals do not pile up for good. `messages` is the full list; the predicate takes
 * indices of it.
 */
function pinnedFor(messages, turnStart) {
	const lastAssistant = lastIndexWhere(messages, (m) => m?.role === "assistant");
	const retrieveFrom = Math.max(turnStart, 0);
	return (m, i) =>
		(lastAssistant >= 0 && i > lastAssistant && isToolOutput(m)) ||
		(i >= retrieveFrom && m?.role === "toolResult" && m.toolName === "recall");
}

/** Re-applies whatever form a text got on an earlier turn. */
function stickyOne(message, store) {
	return rewriteMessage(message, (s) => store.form("out", hashId(s))?.compressed ?? s);
}

/** Phase A: compress tool output. Built from out[i]. */
function compressOne(message, store, compressors) {
	return rewriteMessage(message, (s, toolName) => compressText(s, toolName, store, compressors));
}

/** Phase A2: replace long tool output with a one-line marker. */
function collapseText(text, toolName, store) {
	const stub = `[old ${toolName || "bash"} output: ${lineCount(text)} lines, ${text.length} chars hidden · recall id=${hashId(text)}]`;
	store.remember("out", text, stub, true);
	return stub;
}

function collapseOne(message, store) {
	return rewriteMessage(message, (s, toolName) =>
		s.length > COLLAPSE_MIN_CHARS ? collapseText(s, toolName, store) : s,
	);
}

/**
 * Sets out[i] to `candidate` and returns the new total. A candidate that is `base` itself
 * means "nothing to add": whatever out[i] holds (the sticky form) stays.
 */
function apply(out, i, base, candidate, total) {
	if (candidate === base) return total;
	const delta = requestSize(candidate) - requestSize(out[i]);
	out[i] = candidate;
	return total + delta;
}

const turnStates = new WeakMap();

/**
 * Phases A and A2 of cutHistory, oldest message first, each down to BAND of the target: compress tool
 * output, then collapse what is still above it. Returns the new total.
 */
function shrinkToBand(list, out, limit, total, target, store, compressors, pinned) {
	const goal = BAND * target;
	for (let i = 0; i < limit && total > goal; i++) {
		if (pinned(list[i], i)) continue;
		total = apply(out, i, out[i], compressOne(out[i], store, compressors), total);
	}
	for (let i = 0; i < limit && total > goal; i++) {
		if (pinned(list[i], i)) continue;
		total = apply(out, i, list[i], collapseOne(list[i], store), total);
	}
	return total;
}

/**
 * The pipeline that shrinks one history list toward `target` serialized characters:
 *   1. Sticky: every form already chosen for a text is re-applied, even when under target.
 *   2. Above target: compress old tool output (A, oldest first) down to 0.7 × target.
 *   3. Still above: collapse old tool output and tool-call strings to markers (A2, oldest
 *      first) down to 0.7 × target. Collapsed text is retrievable, so nothing is lost.
 *   4. Still above target: the priority trim in trim.ts (B), which may cut user messages.
 * The newest PROTECTED_TAIL messages of `list` are never touched. Finally, signed reasoning
 * after the first changed message is dropped (see dropSignedThinking).
 */
function cutHistory(
	list,
	target,
	store,
	compressors,
	protect = PROTECTED_TAIL,
	turnStart = list.length - 1,
	pinned = () => false,
) {
	const limit = Math.max(0, list.length - protect);
	const out = list.map((m, i) => (i < limit && !pinned(m, i) ? stickyOne(m, store) : m));
	let total = requestSize(out);
	if (total > target) total = shrinkToBand(list, out, limit, total, target, store, compressors, pinned);
	const result = total > target ? guardMessages(out, target, store, pinned) : out;
	return dropSignedThinking(list, result, turnStart);
}

/**
 * APIs whose thinking signatures Anthropic verifies. Other providers reuse thinkingSignature for
 * other data (DeepSeek's reasoning_content, OpenAI reasoning items), which is not validated.
 */
const SIGNING_APIS = new Set(["anthropic-messages", "bedrock-converse-stream"]);

/** A block the provider verifies against the text before it: Anthropic signed thinking, or redacted thinking. */
export const isSignedBlock = (block, message) =>
	block?.type === "redacted_thinking" ||
	(block?.type === "thinking" && SIGNING_APIS.has(message?.api) && Boolean(block.thinkingSignature || block.signature));

export const hasSignedBlock = (m) =>
	m?.role === "assistant" && Array.isArray(m.content) && m.content.some((block) => isSignedBlock(block, m));

/**
 * Anthropic signs every thinking block over everything before it, so a signed block is only
 * valid while the text before it is unchanged. For every assistant message at or after the first
 * changed index, signed and redacted thinking is removed; the provider does not need a finished
 * turn's reasoning. Assistant messages after `turnStart` (the current turn) are never touched.
 * Unsigned thinking, text and tool calls stay. An assistant left with no content gets
 * REASONING_TRIMMED. Returns `result` untouched when nothing changed.
 */
function dropSignedThinking(list, result, turnStart) {
	const first = result.findIndex((m, i) => m !== list[i]);
	if (first === -1) return result;
	return result.map((message, i) => {
		if (i < first || i > turnStart || !hasSignedBlock(message)) return message;
		let content = message.content.filter((block) => !isSignedBlock(block, message));
		if (content.length === 0) content = [{ type: "text", text: REASONING_TRIMMED }];
		return { ...message, content };
	});
}

function lastIndexWhere(list, predicate) {
	for (let i = list.length - 1; i >= 0; i--) if (predicate(list[i], i)) return i;
	return -1;
}

/**
 * A turn starts at a message that is not the model's own output or a tool result, unless it
 * directly follows a tool result. That case is a steering message: pi delivers it inside the
 * same tool loop, and the provider merges it into the tool-result turn, so the turn goes on.
 */
const isTurnStart = (messages, t) =>
	messages[t]?.role !== "assistant" &&
	messages[t]?.role !== "toolResult" &&
	(t === 0 || messages[t - 1]?.role !== "toolResult");

export const turnStartIndex = (messages) => lastIndexWhere(messages, (_, i) => isTurnStart(messages, i));

const fingerprint = (list) => createHash("sha1").update(JSON.stringify(list)).digest("hex");

/**
 * A frozen cut of messages[0..n). `forms[i]` is set only where the cut changed message i, so a
 * replay keeps the current message object everywhere else.
 */
function freeze(raw, out) {
	return { n: raw.length, key: fingerprint(raw), forms: out.map((m, i) => (m !== raw[i] ? m : undefined)) };
}

const replay = (frozen, messages) => messages.map((m, i) => (i < frozen.n ? (frozen.forms[i] ?? m) : m));

/** Puts back the original assistant messages after `from`: the current turn's assistant messages are never changed. */
function restoreAssistants(out, messages, from) {
	for (let i = from + 1; i < out.length; i++) if (messages[i]?.role === "assistant") out[i] = messages[i];
}

/** Applies `pass` to the tool output after index `from`, oldest first, while the total is over `hard`. Returns the new total. */
function cutToolOutputAfter(out, messages, from, hard, total, pinned, pass) {
	for (let i = from + 1; i < out.length && total > hard; i++) {
		if (!isToolOutput(messages[i]) || pinned(messages[i], i)) continue;
		total = apply(out, i, messages[i], pass(messages[i]), total);
	}
	return total;
}

/**
 * The emergency cut, for a list that is over `hard` after the normal cut. The current turn is
 * everything after `turnStart`.
 *   - If the current turn holds a signed block, the bytes before it are fixed: the list keeps
 *     `base` (the cut already sent) and only tool output after the newest signed assistant is cut.
 *   - Otherwise the whole list is re-cut outside its newest PROTECTED_TAIL, the head included,
 *     and then the same tool-output cut runs if still over `hard`.
 * Signed thinking is never dropped by this stage; it only changes tool output. Pinned messages
 * (see pinnedFor) are never cut here either.
 */
function emergencyCut(messages, base, turnStart, target, hard, store, compressors, pinned) {
	const currentSigned = messages.slice(turnStart + 1).some(hasSignedBlock);
	// The current turn's assistant messages are never changed: cutHistory's trim passes may
	// strip reasoning from them (the provider then rejects their tool calls), so they are restored.
	const from = turnStart >= 0 ? turnStart : messages.length - 1;
	const out = currentSigned
		? base.slice()
		: cutHistory(messages, target, store, compressors, PROTECTED_TAIL, from, pinned);
	restoreAssistants(out, messages, from);
	let total = requestSize(out);
	if (total <= hard) return out;
	// In a turn with signed blocks this loop only reaches output after the newest signed assistant and
	// before the last assistant message (pinned output is skipped below).
	const newestSigned = Math.max(turnStart, lastIndexWhere(messages, hasSignedBlock));
	for (const pass of [(m) => compressOne(m, store, compressors), (m) => collapseOne(m, store)]) {
		total = cutToolOutputAfter(out, messages, newestSigned, hard, total, pinned, pass);
	}
	return out;
}

/**
 * The cut for this request, as { state, mode }. A frozen cut that still applies is replayed (mode
 * "reuse"). Otherwise the head up to the current turn start is cut afresh ("turn"), or the whole
 * list when there is no turn start ("none").
 */
function cutForTurn(messages, turnStart, target, store, compressors, pinned) {
	const frozen = turnStates.get(store);
	if (isReplayable(frozen, messages, turnStart)) return { state: frozen, mode: "reuse" };
	if (turnStart >= 0) {
		const head = messages.slice(0, turnStart + 1);
		return {
			state: freeze(head, cutHistory(head, target, store, compressors, PROTECTED_TAIL, turnStart, pinned)),
			mode: "turn",
		};
	}
	return {
		state: freeze(
			messages,
			cutHistory(messages, target, store, compressors, PROTECTED_TAIL, messages.length - 1, pinned),
		),
		mode: "none",
	};
}

/** A frozen cut still applies when the messages start with the same bytes and the current turn starts within the frozen prefix. */
function isReplayable(frozen, messages, turnStart) {
	return (
		Boolean(frozen) &&
		frozen.n <= messages.length &&
		turnStart < frozen.n &&
		fingerprint(messages.slice(0, frozen.n)) === frozen.key
	);
}

/**
 * Shrinks `messages` toward `target` serialized characters, cutting only at turn boundaries.
 *
 * A turn starts at a message that is not an assistant or tool result, unless it directly follows a
 * tool result (a steering message, which continues the tool loop). The history up to and including
 * that message (the "head") is cut by cutHistory, and the cut is frozen:
 *   - later requests of the same turn replay the frozen cut onto the current messages, so the head
 *     never changes while the turn's signed blocks depend on it;
 *   - a new turn start decides new cuts on the new head.
 * With no turn start, the whole list is cut to the target and that cut is frozen the same way.
 * Signed thinking is an Anthropic (or Bedrock) signature only: other providers' thinkingSignature
 * values are ignored. Signed thinking after the first changed message is dropped, except in the
 * current turn: its assistant messages are never changed, by any stage.
 * In every mode, if the result is still over `hard` (the larger of target and hardLimit), an
 * emergency cut runs and its result is frozen. If the current turn holds a signed block, only tool
 * output after the newest signed assistant is cut (earlier bytes are fixed by the signature), so the
 * limit can be exceeded when one turn holds many signed tool calls.
 * Pinned messages (every tool output after the last assistant message, and every recall
 * result of the current turn) are never cut by any stage. If the result is still over `hard` after
 * the emergency cut, it is sent as it is and reported as "over"; nothing else is cut to force it under.
 * Returns { messages, mode }. Under target with nothing cut, `messages` is the same reference.
 * mode is "turn", "reuse", "emergency", "over", "none" (no turn start), or "off" when target is 0.
 */
export function guard(messages, { target, store, compressors = COMPRESSORS, hardLimit = HARD_LIMIT_CHARS } = {}) {
	if (!(target > 0)) return { messages, mode: "off" };
	const hard = Math.max(target, hardLimit);
	const turnStart = turnStartIndex(messages);
	const pinned = pinnedFor(messages, turnStart);
	let { state, mode } = cutForTurn(messages, turnStart, target, store, compressors, pinned);
	let out = replay(state, messages);
	if (requestSize(out) > hard) {
		state = freeze(messages, emergencyCut(messages, out, turnStart, target, hard, store, compressors, pinned));
		out = replay(state, messages);
		mode = requestSize(out) > hard ? "over" : "emergency";
	}
	turnStates.set(store, state);
	return { messages: out.some((m, i) => m !== messages[i]) ? out : messages, mode };
}
