// @ts-nocheck -- ported untyped from yet-another-harness PR #16 (context-guard); behaviour is pinned by tests/guard-*.test.ts. Typing it is a follow-up.
/** Picks the compressor for a piece of tool output: json, code, listing, log or plain. */

const CODE_LINE = /^\s*(export |async |def |class |function |interface |type |const |let |fn |pub |struct |impl |import |from )/;
const PATH_LINE = /^[\w.\-\/]+(:\d+)?(:|$)/;
const LISTING_TOOLS = new Set(["grep", "find", "ls", "glob"]);
const LOG_LINE = /\b(error|fail(ed|ure)?|warn(ing)?|exception|panic)\b|^\s+at |✖|not ok/i;

const nonEmptyLines = (text) => text.split("\n").filter((line) => line.trim() !== "");

function isJson(text) {
  const trimmed = text.trim();
  if (!trimmed.startsWith("[") && !trimmed.startsWith("{")) return false;
  try {
    JSON.parse(trimmed);
    return true;
  } catch {
    return false;
  }
}

function looksLikeCode(lines) {
  const matches = lines.filter((line) => CODE_LINE.test(line)).length;
  return matches >= 3 && matches >= 0.2 * lines.length;
}

function looksLikePaths(lines) {
  if (lines.length === 0) return false;
  const matches = lines.filter((line) => PATH_LINE.test(line) && line.includes("/")).length;
  return matches >= 0.7 * lines.length;
}

function hasLogSignal(lines) {
  if (lines.some((line) => LOG_LINE.test(line))) return true;
  const counts = new Map();
  for (const line of lines) {
    const n = (counts.get(line) ?? 0) + 1;
    if (n >= 3) return true;
    counts.set(line, n);
  }
  return false;
}

export function route(text, toolName) {
  if (isJson(text)) return "json";
  const lines = nonEmptyLines(text);
  if (toolName === "read") return lines.some((line) => LOG_LINE.test(line)) ? "log" : "code";
  if (looksLikeCode(lines)) return "code";
  if (LISTING_TOOLS.has(toolName) || looksLikePaths(lines)) return "listing";
  if (toolName === "bash" || hasLogSignal(lines)) return "log";
  return "plain";
}
