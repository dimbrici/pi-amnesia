import { COMPRESSORS } from "../guard/compress/index.js";
import { route } from "../guard/router.js";
import { hashId, type Store } from "../guard/store.js";

/** Texts shorter than this are never compressed. */
export const MIN_COMPRESS_CHARS = 2_000;
const HEAD_TAIL_BUDGET = 1_500;
/** A compressed text must come out under this share of its original length. */
const KEEP_RATIO = 0.8;

type Compressors = Record<string, (text: string) => string>;

const lineCount = (text: string): number => text.split("\n").length;

export function marker(id: string, kind: string, lineCountValue: number): string {
	return `\n[compressed ${kind}: ${lineCountValue} lines → summary · full text: recall id=${id}]`;
}

function headTail(text: string): string {
	const head = Math.floor(HEAD_TAIL_BUDGET * 0.7);
	const tail = HEAD_TAIL_BUDGET - head;
	return `${text.slice(0, head)}\n[…]\n${text.slice(text.length - tail)}`;
}

const fitsKeepRatio = (result: string, text: string): boolean => result.length < KEEP_RATIO * text.length;

function kindSummary(text: string, id: string, kind: string, compressors: Compressors): string | undefined {
	if (kind === "plain") return undefined;
	const compress = compressors[kind];
	if (!compress) return undefined;
	const body = compress(text);
	return body === text ? undefined : body + marker(id, kind, lineCount(text));
}

/**
 * Compresses one text block and registers the original in `store`. The kind-specific
 * compressor runs first; when it does not shrink below KEEP_RATIO, head/tail framing
 * is used instead so no text is truncated without a recall marker.
 */
export function compressText(
	text: string,
	toolName: string | undefined,
	store: Store,
	compressors: Compressors = COMPRESSORS,
): string {
	if (typeof text !== "string" || store.isForm("out", text)) return text;
	const id = hashId(text);
	const applied = store.form("out", id);
	if (applied) return applied.compressed;
	if (text.length < MIN_COMPRESS_CHARS) return text;
	let result = kindSummary(text, id, route(text, toolName), compressors);
	if (result === undefined || !fitsKeepRatio(result, text)) {
		result = headTail(text) + marker(id, "plain", lineCount(text));
	}
	if (!fitsKeepRatio(result, text)) return text;
	store.remember("out", text, result);
	return result;
}
