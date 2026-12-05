// @ts-nocheck -- ported untyped from yet-another-harness PR #16 (context-guard); behaviour is pinned by tests/guard-*.test.ts. Typing it is a follow-up.
/**
 * Code compressor: reduces an old source-file read to an outline of its signature
 * lines. Every kept line carries its original line number (L<n>:) so the model can
 * fetch exact ranges later. The caller appends the retrieval marker, not this module.
 *
 * Contract: compress(text) returns a shorter summary of `text`, or `text` itself when
 * this compressor does not apply (fewer than 80 lines).
 * Pure: no I/O, no globals, deterministic (same input, same output).
 */

const MIN_LINES = 80;
const MAX_WIDTH = 160;
const HEAD_LINES = 40;
const TAIL_LINES = 20;
const MAX_SIGNATURES = 300;
const KEEP_FIRST = 200;
const KEEP_LAST = 50;
const PREFIX_THRESHOLD = 0.8;

const NUMBER_PREFIX = /^\s*(\d+)(\t|: |\| )/;
const SIGNATURE =
  /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function\b\*?|class\s|interface\s|type\s+[A-Za-z_$]|enum\s|const\s+\w+\s*=\s*(?:async\s*)?\(|def\s|fn\s|pub\s+(?:fn|struct|enum|trait)\s|struct\s|impl\b|trait\s|func\s|module\s|namespace\s)/;
const METHOD = /^\s{2,}(?:async\s+)?(?:static\s+)?(?:get\s+|set\s+)?([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*\{\s*$/;
const METHOD_KEYWORDS = new Set(["if", "for", "while", "switch", "catch", "with", "function"]);
const DECORATOR = /^\s*@\w+/;
const IMPORT = /^\s*(?:import\s|from\s+\S+\s+import\s|use\s|require\(|#include\s)/;
const TAG_COMMENT = /(?:\/\/|#|\/\*|^\s*\*|--|<!--).*\b(?:TODO|FIXME|HACK|XXX)\b/;
const SHEBANG = /^#!/;

function isMethod(body) {
  const match = METHOD.exec(body);
  return match !== null && !METHOD_KEYWORDS.has(match[1]);
}

// Each entry: { n: original line number, body: line text without any read-tool prefix }.
function numberLines(lines) {
  let nonEmpty = 0;
  let prefixed = 0;
  for (const line of lines) {
    if (line.trim() === "") continue;
    nonEmpty += 1;
    if (NUMBER_PREFIX.test(line)) prefixed += 1;
  }
  const usePrefix = nonEmpty > 0 && prefixed >= PREFIX_THRESHOLD * nonEmpty;
  return lines.map((line, index) => {
    if (usePrefix) {
      const match = NUMBER_PREFIX.exec(line);
      if (match) return { n: Number(match[1]), body: line.slice(match[0].length) };
    }
    return { n: index + 1, body: line };
  });
}

function render(entry) {
  return `L${entry.n}: ${entry.body.trimEnd().slice(0, MAX_WIDTH)}`;
}

// Emits the entries in order, inserting a gap marker wherever line numbers skip.
function withGaps(entries) {
  const out = [];
  let previous = null;
  for (const entry of entries) {
    if (previous !== null && entry.n - previous.n > 1) {
      out.push(`  … ${entry.n - previous.n - 1} lines`);
    }
    out.push(render(entry));
    previous = entry;
  }
  return out;
}

export function compress(text) {
  const lines = text.split("\n");
  if (lines.length < MIN_LINES) return text;

  const parsed = numberLines(lines);
  const kept = [];
  const importNumbers = [];
  let pendingDecorators = [];
  let signatureCount = 0;

  parsed.forEach((entry, index) => {
    const { n, body } = entry;
    if (index === 0 && SHEBANG.test(body)) {
      kept.push(entry);
      pendingDecorators = [];
    } else if (IMPORT.test(body)) {
      importNumbers.push(n);
      pendingDecorators = [];
    } else if (DECORATOR.test(body)) {
      pendingDecorators.push(entry);
    } else if (SIGNATURE.test(body) || isMethod(body)) {
      signatureCount += 1;
      kept.push(...pendingDecorators, entry);
      pendingDecorators = [];
    } else if (TAG_COMMENT.test(body)) {
      kept.push(entry);
      pendingDecorators = [];
    } else {
      pendingDecorators = [];
    }
  });

  if (signatureCount === 0) {
    const head = parsed.slice(0, HEAD_LINES);
    const tail = parsed.slice(-TAIL_LINES);
    return withGaps([...head, ...tail]).join("\n");
  }

  const shown =
    signatureCount > MAX_SIGNATURES ? [...kept.slice(0, KEEP_FIRST), ...kept.slice(-KEEP_LAST)] : kept;

  const out = [`outline of ${lines.length} lines (kept ${signatureCount} signature lines)`];
  if (importNumbers.length > 0) {
    const first = importNumbers[0];
    const last = importNumbers[importNumbers.length - 1];
    out.push(`imports: ${importNumbers.length} (L${first}-L${last})`);
  }
  out.push(...withGaps(shown));
  return out.join("\n");
}
