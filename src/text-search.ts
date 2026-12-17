export const DEFAULT_EXCERPT_MAX_CHARS = 240;
const EXCERPT_LEAD_CHARS = 40;

export function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export type LiteralQueryResult = { ok: true; pattern: RegExp } | { ok: false; error: string };

/** Validate and compile a single-line, literal, case-insensitive search query. */
export function compileLiteralQuery(query: string, maxLength: number): LiteralQueryResult {
	const term = query.trim();
	if (!term || term.length > maxLength || /[\r\n\u2028\u2029]/u.test(term)) {
		return {
			ok: false,
			error: `query must be a non-empty single line of at most ${maxLength} characters`,
		};
	}
	return { ok: true, pattern: new RegExp(escapeRegExp(term), "iu") };
}

/** Extract a bounded single-line excerpt around `matchIndex`, stripping trailing CR. */
export function formatMatchExcerpt(
	text: string,
	matchIndex: number,
	options: { maxLength?: number; includeLineNumber?: boolean; trimTrailing?: boolean } = {},
): string {
	const maxLength = options.maxLength ?? DEFAULT_EXCERPT_MAX_CHARS;
	const lineStart = text.lastIndexOf("\n", matchIndex) + 1;
	const nextLine = text.indexOf("\n", matchIndex);
	const rawLineEnd = nextLine === -1 ? text.length : nextLine;
	const lineEnd = rawLineEnd > lineStart && text[rawLineEnd - 1] === "\r" ? rawLineEnd - 1 : rawLineEnd;
	const from = Math.max(lineStart, matchIndex - EXCERPT_LEAD_CHARS);
	const to = Math.min(lineEnd, from + maxLength);
	const rawBody = text.slice(from, to);
	const body = options.trimTrailing ? rawBody.trimEnd() : rawBody;
	const excerpt = `${from > lineStart ? "…" : ""}${body}${to < lineEnd ? "…" : ""}`;
	if (!options.includeLineNumber) return excerpt;
	const lineNumber = text.slice(0, lineStart).split("\n").length;
	return `L${lineNumber}: ${excerpt}`;
}
