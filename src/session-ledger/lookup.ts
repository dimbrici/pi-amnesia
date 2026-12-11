import type { Observation, Reflection } from "./types.js";

const STOPWORDS = new Set([
	"about",
	"after",
	"again",
	"against",
	"also",
	"been",
	"before",
	"being",
	"between",
	"both",
	"could",
	"does",
	"doing",
	"done",
	"down",
	"during",
	"each",
	"from",
	"have",
	"having",
	"here",
	"into",
	"just",
	"more",
	"most",
	"must",
	"need",
	"only",
	"other",
	"over",
	"same",
	"should",
	"some",
	"such",
	"than",
	"that",
	"their",
	"them",
	"then",
	"there",
	"these",
	"they",
	"this",
	"those",
	"through",
	"under",
	"until",
	"user",
	"using",
	"very",
	"want",
	"were",
	"what",
	"when",
	"where",
	"which",
	"while",
	"will",
	"with",
	"would",
]);

const ANCHOR_PATTERN = /[/_.\-:]|[a-z][A-Z]|[a-z]\d|\d[a-z]/;
const TOKEN_SPLIT = /[^a-z0-9/_.:-]+/i;
const WORD_SPLIT = /[^a-z0-9]+/i;

const ANCHOR_WEIGHT = 3;
const TOKEN_WEIGHT = 1;
const MIN_SHARED_TOKENS_WITHOUT_ANCHOR = 2;

type LexicalFeatures = {
	tokens: Set<string>;
	anchors: Set<string>;
};

function addNormalizedWords(raw: string, tokens: Set<string>): void {
	for (const part of raw.split(WORD_SPLIT)) {
		const word = part.toLowerCase();
		if (word.length < 3 || STOPWORDS.has(word)) continue;
		tokens.add(word);
	}
}

function extractFeatures(text: string): LexicalFeatures {
	const tokens = new Set<string>();
	const anchors = new Set<string>();
	for (const raw of text.split(TOKEN_SPLIT)) {
		const trimmed = raw.replace(/^[:.-]+|[:.-]+$/g, "");
		if (trimmed.length < 3) continue;
		if (ANCHOR_PATTERN.test(trimmed)) anchors.add(trimmed.toLowerCase());
		addNormalizedWords(trimmed, tokens);
	}
	return { tokens, anchors };
}

function collectQueryFeatures(observations: readonly Observation[]): LexicalFeatures {
	const tokens = new Set<string>();
	const anchors = new Set<string>();
	for (const observation of observations) {
		const features = extractFeatures(observation.content);
		for (const token of features.tokens) tokens.add(token);
		for (const anchor of features.anchors) anchors.add(anchor);
	}
	return { tokens, anchors };
}

function overlapCount(left: ReadonlySet<string>, right: ReadonlySet<string>): number {
	let hits = 0;
	for (const item of left) {
		if (right.has(item)) hits++;
	}
	return hits;
}

function scoreReflection(reflection: Reflection, query: LexicalFeatures): number {
	const features = extractFeatures(reflection.content);
	const anchorHits = overlapCount(features.anchors, query.anchors);
	const tokenHits = overlapCount(features.tokens, query.tokens);
	if (anchorHits === 0 && tokenHits < MIN_SHARED_TOKENS_WITHOUT_ANCHOR) return 0;
	return anchorHits * ANCHOR_WEIGHT + tokenHits * TOKEN_WEIGHT;
}

/**
 * Keyword/subject lookup (D-16, D-23): rank active reflections that share
 * identifiers, paths, or non-stopword terms with the incoming observations so
 * older reflections on the same subject are not hidden by newest-first budgets.
 */
export function rankRelatedReflections(
	reflections: readonly Reflection[],
	observations: readonly Observation[],
	limit = 16,
): Reflection[] {
	if (reflections.length === 0 || observations.length === 0 || limit <= 0) return [];
	const query = collectQueryFeatures(observations);
	const scored = reflections
		.map((reflection, index) => ({ reflection, index, score: scoreReflection(reflection, query) }))
		.filter((item) => item.score > 0);
	scored.sort((a, b) => b.score - a.score || b.index - a.index);
	return scored.slice(0, limit).map((item) => item.reflection);
}
