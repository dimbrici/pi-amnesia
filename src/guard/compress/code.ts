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

/**
 * What a numbered line is for the outline: "keep" (shebang, tag comment), "import", "decorator" (held
 * until the signature it decorates), "signature", or "other".
 */
function lineKind(body, index) {
	if (index === 0 && SHEBANG.test(body)) return "keep";
	if (IMPORT.test(body)) return "import";
	if (DECORATOR.test(body)) return "decorator";
	if (SIGNATURE.test(body) || isMethod(body)) return "signature";
	if (TAG_COMMENT.test(body)) return "keep";
	return "other";
}

/**
 * The lines the outline keeps: signature lines with the decorators above them, shebang and tag
 * comments, and the import line numbers. Only a decorator waits for the next line; any other line
 * clears the wait.
 */
function classifyLines(parsed) {
	const kept = [];
	const importNumbers = [];
	let pendingDecorators = [];
	let signatureCount = 0;
	parsed.forEach((entry, index) => {
		const kind = lineKind(entry.body, index);
		if (kind === "decorator") {
			pendingDecorators.push(entry);
			return;
		}
		if (kind === "signature") {
			signatureCount += 1;
			kept.push(...pendingDecorators, entry);
		} else if (kind === "keep") {
			kept.push(entry);
		} else if (kind === "import") {
			importNumbers.push(entry.n);
		}
		pendingDecorators = [];
	});
	return { kept, importNumbers, signatureCount };
}

/** Signature lines beyond MAX_SIGNATURES keep only the first and last of them. */
function capSignatures(kept, signatureCount) {
	return signatureCount > MAX_SIGNATURES ? [...kept.slice(0, KEEP_FIRST), ...kept.slice(-KEEP_LAST)] : kept;
}

/** The import line of the outline, or nothing when the file has no imports. */
function importSummary(importNumbers) {
	if (importNumbers.length === 0) return [];
	const first = importNumbers[0];
	const last = importNumbers[importNumbers.length - 1];
	return [`imports: ${importNumbers.length} (L${first}-L${last})`];
}

export function compress(text) {
	const lines = text.split("\n");
	if (lines.length < MIN_LINES) return text;

	const parsed = numberLines(lines);
	const { kept, importNumbers, signatureCount } = classifyLines(parsed);
	// No signature at all: the head and tail of the file are the only outline there is.
	if (signatureCount === 0) return withGaps([...parsed.slice(0, HEAD_LINES), ...parsed.slice(-TAIL_LINES)]).join("\n");
	const header = `outline of ${lines.length} lines (kept ${signatureCount} signature lines)`;
	return [header, ...importSummary(importNumbers), ...withGaps(capSignatures(kept, signatureCount))].join("\n");
}
