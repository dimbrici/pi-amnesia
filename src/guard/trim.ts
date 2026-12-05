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
const UNSENT_KEYS = new Set(["details", "usage", "responseId", "timestamp", "model", "api", "provider", "stopReason", "errorMessage"]);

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
const MARKER_POST = " chars hidden here by a client-side trim to fit the request size limit; the full text is still in the session. Re-read the source or ask if you need it ...]";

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

function trimBlock(block, keep) {
  if (block?.type === "text" && typeof block.text === "string" && block.text.length >= MIN_TRIM_CHARS) {
    const text = trimText(block.text, keep);
    return text === block.text ? block : { ...block, text };
  }
  if (block?.type === "thinking" && typeof block.thinking === "string" && block.thinking.length >= MIN_TRIM_CHARS) {
    // Providers may verify a thinking signature, so leave signed thinking alone.
    if (block.thinkingSignature || block.signature) return block;
    const thinking = trimText(block.thinking, keep);
    return thinking === block.thinking ? block : { ...block, thinking };
  }
  return block;
}

/**
 * Last resort for an old assistant turn: drop reasoning blocks. Tool-call arguments are never
 * rewritten: a model copies a marker in them as a real command or file body.
 */
function dropReasoning(message) {
  if (message.role !== "assistant" || !Array.isArray(message.content)) return message;
  let changed = false;
  let content = message.content.flatMap((block) => {
    if (block?.type === "thinking") { changed = true; return []; }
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

function trimMessage(message, keep) {
  const field = TEXT_FIELD.get(message.role);
  if (field) {
    const text = message[field];
    if (typeof text !== "string" || text.length < MIN_TRIM_CHARS) return message;
    const next = trimText(text, keep);
    return next === text ? message : { ...message, [field]: next };
  }
  if (typeof message.content === "string") {
    return message.content.length >= MIN_TRIM_CHARS ? { ...message, content: trimText(message.content, keep) } : message;
  }
  if (!Array.isArray(message.content)) return message;
  let changed = false;
  const content = message.content.map((block) => {
    const next = trimBlock(block, keep);
    if (next !== block) changed = true;
    return next;
  });
  return changed ? { ...message, content } : message;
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
const OM_HEADER = "## Reflections";

/** Marker for a cut that drops whole lines (or characters of one line). */
function cutMarker(lines, chars, id) {
  return `[… ${lines} lines, ${chars} chars hidden; search them with recall id=${id} grep="<word>" or lines="a-b"]`;
}

/** Marker for OM reflections dropped from the "## Reflections" section. */
function omMarker(count, id) {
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

function cutLinesRaw(text, need, id) {
  if (!(need > 0)) return text;
  const kept = keptFor(text.length, need);
  if (kept >= text.length) return text;
  const lines = text.split("\n");
  const headBudget = Math.floor(kept * HEAD_SHARE);
  const tailBudget = kept - headBudget;
  let headN = 0;
  let headLen = 0;
  while (headN < lines.length && headLen + lines[headN].length + 1 <= headBudget) headLen += lines[headN++].length + 1;
  let tailN = 0;
  let tailLen = 0;
  while (tailN < lines.length - headN && tailLen + lines[lines.length - 1 - tailN].length + 1 <= tailBudget) {
    tailLen += lines[lines.length - 1 - tailN].length + 1;
    tailN++;
  }
  if (headN === 0 && tailN === 0) return charCut(text, kept, id);
  const hiddenN = lines.length - headN - tailN;
  if (hiddenN <= 0) return charCut(text, kept, id);
  const hidden = lines.slice(headN, lines.length - tailN).join("\n");
  const marker = cutMarker(hiddenN, hidden.length, id);
  return [...lines.slice(0, headN), marker, ...lines.slice(lines.length - tailN)].join("\n");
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
  const header = lines.indexOf(OM_HEADER);
  if (header < 0) return cutLines(text, need, id);
  let end = header + 1;
  while (end < lines.length && !lines[end].startsWith("## ")) end++;
  let first = header + 1;
  if (first < end && lines[first].startsWith("(")) first++;
  const reflections = [];
  for (let k = first; k < end; k++) if (REFLECTION_LINE.test(lines[k])) reflections.push(k);
  if (reflections.length < 2) return cutLines(text, need, id);

  let dropped = 0;
  let removed = 0;
  let enough = false;
  while (dropped < reflections.length - 1) {
    removed += lines[reflections[dropped]].length + 1;
    dropped++;
    if (removed - omMarker(dropped, id).length - 1 >= need) { enough = true; break; }
  }
  const gone = new Set(reflections.slice(0, dropped));
  const marker = omMarker(dropped, id);
  const out = [];
  lines.forEach((line, k) => {
    if (k === first) out.push(marker);
    if (!gone.has(k)) out.push(line);
  });
  const result = out.join("\n");
  if (enough) return result;
  const saved = removed - marker.length - 1;
  return cutLines(result, need - saved, id);
}

/**
 * Cuts `need` chars from the text of a message: the summary field of a summary, or the largest
 * text block (or the content string) of a user message. Returns the message itself when there is
 * nothing to cut.
 */
function budgetCut(message, need, store, targetChars, total) {
  let text;
  let withText;
  if (isSummary(message)) {
    text = message.summary;
    withText = (t) => ({ ...message, summary: t });
  } else if (typeof message.content === "string") {
    text = message.content;
    withText = (t) => ({ ...message, content: t });
  } else if (Array.isArray(message.content)) {
    let best = -1;
    message.content.forEach((b, k) => {
      if (b?.type === "text" && typeof b.text === "string" && (best < 0 || b.text.length > message.content[best].text.length)) best = k;
    });
    if (best < 0) return message;
    text = message.content[best].text;
    withText = (t) => ({ ...message, content: message.content.map((b, k) => (k === best ? { ...b, text: t } : b)) });
  } else {
    return message;
  }
  if (typeof text !== "string" || text.length < MIN_TRIM_CHARS) return message;

  const id = hashId(text);
  const sticky = store?.form("trim", id);
  if (sticky) {
    const candidate = withText(sticky.compressed);
    if (total - size(message) + size(candidate) <= targetChars) {
      store.remember("trim", text, sticky.compressed); // re-inserts the original as newest, so it outlives newer ones
      return candidate;
    }
  }
  const cut = isSummary(message) ? cutOmSummary(text, need, id) : cutLines(text, need, id);
  if (cut.length >= text.length) return message;
  store?.remember("trim", text, cut);
  return withText(cut);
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
  for (const pass of PASSES) {
    for (let i = 0; i < limit && total > targetChars; i++) {
      if (!pass.applies(out[i]) || pinned(out[i], i)) continue;
      const next = pass.trim(out[i], pass.keep);
      if (next === out[i]) continue;
      total += size(next) - size(out[i]);
      out[i] = next;
    }
    if (total <= targetChars) break;
  }
  const goal = BAND * targetChars;
  for (const applies of [isUser, isSummary]) {
    for (let i = 0; i < limit && total > targetChars; i++) {
      if (!applies(out[i])) continue;
      const next = budgetCut(out[i], total - goal, store, targetChars, total);
      if (next === out[i]) continue;
      total += size(next) - size(out[i]);
      out[i] = next;
    }
  }
  return out;
}
