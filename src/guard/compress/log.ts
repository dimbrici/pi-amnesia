// @ts-nocheck -- ported untyped from yet-another-harness PR #16 (context-guard); behaviour is pinned by tests/guard-*.test.ts. Typing it is a follow-up.
/**
 * Log compressor: keeps the head, the tail and error context of a long command/test/build
 * output, collapses repeated lines and marks skipped spans. Contract: compress(text) returns a
 * shorter summary of `text`, or `text` itself when this compressor does not apply.
 * Pure: no I/O, no globals, deterministic (same input, same output).
 */

const MIN_LINES = 60;
const HEAD_LINES = 15;
const TAIL_LINES = 30;
const CONTEXT_LINES = 2;
const ERROR_CAP = 400;
const ERROR_KEEP = 150;

const ERROR_RE =
  /\b(error|errors|fail|failed|failure|failing|warn|warning|exception|panic|fatal|traceback|assert(ion)?)\b|^\s+at |✖|✗|not ok|exit code [1-9]/i;

const normalise = (line) => line.replace(/\d+/g, "#").trim();
const gapLine = (n) => `… ${n} lines …`;

// Error lines collapse only when exactly identical (end whitespace aside), so their numbers and
// codes survive. Other lines collapse when equal after digit normalisation (progress lines etc.).
const collapseKey = (line) =>
  ERROR_RE.test(line) ? `E\u0000${line.replace(/\s+$/, "")}` : `N\u0000${normalise(line)}`;

// Emit lines [from..to] (inclusive), collapsing runs of lines with the same collapse key.
function emitCollapsed(lines, from, to, out) {
  let i = from;
  while (i <= to) {
    const key = collapseKey(lines[i]);
    let j = i;
    while (j + 1 <= to && collapseKey(lines[j + 1]) === key) j++;
    const count = j - i + 1;
    out.push(count >= 2 ? `${lines[i]}  (×${count})` : lines[i]);
    i = j + 1;
  }
}

export function compress(text) {
  const lines = text.split("\n");
  const n = lines.length;
  if (n < MIN_LINES) return text;

  // Error lines plus their context.
  const errorSet = new Set();
  for (let i = 0; i < n; i++) {
    if (!ERROR_RE.test(lines[i])) continue;
    const from = Math.max(0, i - CONTEXT_LINES);
    const to = Math.min(n - 1, i + CONTEXT_LINES);
    for (let j = from; j <= to; j++) errorSet.add(j);
  }

  // Bound the error context: keep the first and last ERROR_KEEP of it.
  let errorIdx = [...errorSet].sort((a, b) => a - b);
  if (errorIdx.length > ERROR_CAP) {
    errorIdx = [...errorIdx.slice(0, ERROR_KEEP), ...errorIdx.slice(-ERROR_KEEP)];
  }

  const keep = new Set(errorIdx);
  for (let i = 0; i < Math.min(HEAD_LINES, n); i++) keep.add(i);
  for (let i = Math.max(0, n - TAIL_LINES); i < n; i++) keep.add(i);
  const order = [...keep].sort((a, b) => a - b);

  // Walk contiguous regions; separate non-adjacent regions with a gap marker.
  const out = [];
  let prevEnd = null;
  let k = 0;
  while (k < order.length) {
    const start = order[k];
    if (prevEnd !== null) out.push(gapLine(start - prevEnd - 1));
    let end = start;
    k++;
    while (k < order.length && order[k] === end + 1) {
      end = order[k];
      k++;
    }
    emitCollapsed(lines, start, end, out);
    prevEnd = end;
  }
  return out.join("\n");
}
