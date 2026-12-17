// Pure parts of the ledger audit (scripts/audit/ledger-audit.mjs): read one pi session file into
// memory items, find candidate pairs (an older reflection and a newer item on the same subject),
// build and parse the judge prompt, and work out whether a stale reflection kept reaching the model
// through later compaction summaries. No file or network access here, so tests drive it directly.

import { basename, dirname } from "node:path";

const OM_OBSERVATIONS_RECORDED = "om.observations.recorded";
const OM_REFLECTIONS_RECORDED = "om.reflections.recorded";
const OM_OBSERVATIONS_DROPPED = "om.observations.dropped";

/**
 * Bumped when the judge prompt or its answer format changes. Cache lines written under another
 * version are asked again.
 */
export const PROMPT_VERSION = 1;

/** Verdicts the judge may return. `superseded` and `contradicted` make a reflection stale. */
export const VERDICTS = ["superseded", "contradicted", "refined", "consistent", "unrelated"];
export const STALE_VERDICTS = new Set(["superseded", "contradicted"]);

/** Memory ids are 12 lowercase hex digits; a summary written with ids marks each line `[id]`. */
const ID_MARKER = /\[[a-f0-9]{12}\]/;

/** Session files below this size are not read for reflections. */
export const MIN_SESSION_BYTES = 100_000;

/**
 * The counts behind one session's funnel. `reflections` is the sum of the buckets from `duplicates`
 * on; `badLines` counts unparsable JSONL lines and is not a reflection bucket.
 * @typedef {{ reflections: number, duplicates: number, noCandidates: number, notSampled: number,
 *   notJudged: number, judged: number, missingVerdicts: number, badLines: number }} Counts
 */

/**
 * `recordedAt` is the ledger entry's time for both kinds. A reflection's `timestamp` is that time too;
 * an observation's `timestamp` is its own event time (model-written local time), which the judge sees.
 * @typedef {{ kind: "reflection", id: string, content: string, entryIndex: number, entryId: string,
 *   timestamp: string | undefined, recordedAt: string | undefined, supportingObservationIds: string[] }} ReflectionItem
 * @typedef {{ kind: "observation", id: string, content: string, entryIndex: number, entryId: string,
 *   timestamp: string | undefined, recordedAt: string | undefined, relevance: string | undefined,
 *   sourceEntryIds: string[] }} ObservationItem
 * @typedef {ReflectionItem | ObservationItem} Item
 * @typedef {{ entryIndex: number, entryId: string, timestamp: string | undefined, summary: string }} Compaction
 * @typedef {{ items: Item[], reflections: ReflectionItem[], compactions: Compaction[],
 *   drops: Map<string, number>, entryCount: number, badLines: number }} SessionLedger
 * @typedef {{ entryIndex: number, entryId: string, timestamp: string | undefined }} Where
 * @typedef {{ items: Item[], compactions: Compaction[], drops: Map<string, number>, seen: Set<string> }} ParseState
 * @typedef {{ verdict: string | null, reason: string }} Verdict
 */

/**
 * Read a session's JSONL text into ordered memory items and compactions. Entries keep file order,
 * which is append order; an id seen twice keeps its first occurrence. `drops` maps each observation id
 * named by an `om.observations.dropped` entry to the index of the first such entry.
 * @param {string} text
 * @returns {SessionLedger}
 */
export function parseSession(text) {
	/** @type {ParseState} */
	const state = { items: [], compactions: [], drops: new Map(), seen: new Set() };
	let entryIndex = -1;
	let badLines = 0;
	for (const line of text.split("\n")) {
		if (line.trim() === "") continue;
		const parsed = parseJsonLine(line);
		if (parsed === undefined) {
			badLines++;
			continue;
		}
		entryIndex++;
		addEntry(state, parsed, entryIndex);
	}
	const reflections = /** @type {ReflectionItem[]} */ (state.items.filter((i) => i.kind === "reflection"));
	return {
		items: state.items,
		reflections,
		compactions: state.compactions,
		drops: state.drops,
		entryCount: entryIndex + 1,
		badLines,
	};
}

/**
 * @param {string} line
 * @returns {any} the parsed value, or `undefined` when the line is not JSON (JSON never yields `undefined`)
 */
function parseJsonLine(line) {
	try {
		return JSON.parse(line);
	} catch {
		return undefined;
	}
}

/**
 * Dispatch one parsed entry by its type. Entries that are not objects still take an index.
 * @param {ParseState} state
 * @param {any} entry
 * @param {number} entryIndex
 */
function addEntry(state, entry, entryIndex) {
	if (!entry || typeof entry !== "object") return;
	/** @type {Where} */
	const where = {
		entryIndex,
		entryId: typeof entry.id === "string" ? entry.id : `#${entryIndex}`,
		timestamp: typeof entry.timestamp === "string" ? entry.timestamp : undefined,
	};
	if (entry.type === "compaction") state.compactions.push(compactionOf(entry, where));
	else if (entry.type === "custom") addCustom(state, entry, where);
}

/**
 * @param {any} entry
 * @param {Where} where
 * @returns {Compaction}
 */
function compactionOf(entry, where) {
	return { ...where, summary: typeof entry.summary === "string" ? entry.summary : "" };
}

/**
 * Route a custom entry by its `customType`; other custom types are not part of the ledger.
 * @param {ParseState} state
 * @param {any} entry
 * @param {Where} where
 */
function addCustom(state, entry, where) {
	if (entry.customType === OM_REFLECTIONS_RECORDED) {
		addItems(state, entry.data?.reflections, (r) => reflectionItem(r, where));
	} else if (entry.customType === OM_OBSERVATIONS_RECORDED) {
		addItems(state, entry.data?.observations, (o) => observationItem(o, where));
	} else if (entry.customType === OM_OBSERVATIONS_DROPPED) {
		addDrops(state, entry.data?.observationIds, where.entryIndex);
	}
}

/**
 * Add each well-formed item not seen before. Malformed items and repeated ids are skipped.
 * @param {ParseState} state
 * @param {unknown} list
 * @param {(x: any) => Item} make
 */
function addItems(state, list, make) {
	for (const x of asArray(list)) {
		if (!isItemShape(x) || state.seen.has(x.id)) continue;
		state.seen.add(x.id);
		state.items.push(make(x));
	}
}

/**
 * @param {any} r
 * @param {Where} where
 * @returns {ReflectionItem}
 */
function reflectionItem(r, where) {
	return {
		kind: "reflection",
		id: r.id,
		content: r.content,
		entryIndex: where.entryIndex,
		entryId: where.entryId,
		timestamp: where.timestamp,
		recordedAt: where.timestamp,
		supportingObservationIds: stringsOf(r.supportingObservationIds),
	};
}

/**
 * An observation keeps its own event time when it has one, and falls back to the entry time.
 * @param {any} o
 * @param {Where} where
 * @returns {ObservationItem}
 */
function observationItem(o, where) {
	return {
		kind: "observation",
		id: o.id,
		content: o.content,
		entryIndex: where.entryIndex,
		entryId: where.entryId,
		timestamp: typeof o.timestamp === "string" ? o.timestamp : where.timestamp,
		recordedAt: where.timestamp,
		relevance: typeof o.relevance === "string" ? o.relevance : undefined,
		sourceEntryIds: stringsOf(o.sourceEntryIds),
	};
}

/**
 * Record the first drop entry for each observation id.
 * @param {ParseState} state
 * @param {unknown} ids
 * @param {number} entryIndex
 */
function addDrops(state, ids, entryIndex) {
	for (const id of asArray(ids)) {
		if (typeof id === "string" && !state.drops.has(id)) state.drops.set(id, entryIndex);
	}
}

/** @param {unknown} v @returns {any[]} */
function asArray(v) {
	return Array.isArray(v) ? v : [];
}

/** @param {unknown} v @returns {string[]} */
function stringsOf(v) {
	return asArray(v).filter((x) => typeof x === "string");
}

/** @param {any} v */
function isItemShape(v) {
	return v && typeof v.id === "string" && v.id.length > 0 && typeof v.content === "string" && v.content.length > 0;
}

const STOPWORDS = new Set(
	`a an and are as at be been but by can did do does for from had has have if in into is it its no not of on or
	so than that the their then there these this those to was were will with without which while who what when
	where why how all any each per via also only now still yet more most less same new old after before over under
	about using used use uses should must may might would could user agent session task tasks work done`
		.split(/\s+/)
		.filter(Boolean),
);

/**
 * Lowercased word tokens without stopwords. Paths, flags and identifiers stay whole
 * (`src/runtime.ts`, `--no-cache`, `compactAfterTokens`).
 * @param {string} text
 * @returns {string[]}
 */
export function tokenize(text) {
	const out = [];
	for (const raw of text.toLowerCase().split(/[^a-z0-9_./#@:-]+/)) {
		const t = raw.replace(/^[.:/-]+|[.:/-]+$/g, "");
		if (t.length < 2 || STOPWORDS.has(t) || /^\d{1,2}$/.test(t)) continue;
		out.push(t);
	}
	return out;
}

/**
 * An anchor names one specific thing: a path (contains `/`), an identifier with `_`, a file name (a dot
 * and 1-5 letters at the end), or a token mixing letters and digits (`qp-006`, `v2`). Two items sharing
 * an anchor are far more likely to be about the same subject. `tokenize` lowercases first, so camelCase
 * is not recognised as such, and a `-` alone does not qualify.
 * @param {string} token
 */
export function isAnchor(token) {
	return /[/_]/.test(token) || /\.[a-z]{1,5}$/.test(token) || (/[a-z]/.test(token) && /\d/.test(token));
}

/**
 * For each reflection, the `k` best-matching items recorded in a later entry, ranked by BM25 with a
 * boost per shared anchor. The reflection's own supporting observations are excluded, and a candidate
 * needs at least `minShared` distinct shared tokens.
 * @param {Item[]} items
 * @param {{ k?: number, minShared?: number, anchorBoost?: number, k1?: number, b?: number }} [options]
 * @returns {Map<string, { item: Item, score: number, shared: string[] }[]>} keyed by reflection id
 */
export function findCandidates(items, options = {}) {
	const { k = 5, minShared = 2, anchorBoost = 0.5, k1 = 1.2, b = 0.75 } = options;
	const index = buildIndex(items);
	const result = new Map();
	items.forEach((item, qi) => {
		if (item.kind !== "reflection") return;
		const ranked = rankCandidates(index, items, item, qi, { minShared, anchorBoost, k1, b });
		if (ranked.length > 0) result.set(item.id, ranked.slice(0, k));
	});
	return result;
}

/**
 * Token postings over all items: `postings` maps token -> (item index -> term frequency).
 * @param {Item[]} items
 */
function buildIndex(items) {
	const docs = items.map((item) => tokenize(item.content));
	const n = docs.length;
	const avgLen = docs.reduce((s, d) => s + d.length, 0) / Math.max(1, n);
	/** @type {Map<string, Map<number, number>>} */
	const postings = new Map();
	docs.forEach((doc, i) => {
		for (const t of doc) {
			if (!postings.has(t)) postings.set(t, new Map());
			const p = postings.get(t);
			p.set(i, (p.get(i) ?? 0) + 1);
		}
	});
	return { docs, n, avgLen, postings };
}

/**
 * Inverse document frequency of a token, smoothed as in BM25.
 * @param {ReturnType<typeof buildIndex>} index
 * @param {string} t
 */
function idf(index, t) {
	const df = index.postings.get(t)?.size ?? 0;
	return Math.log(1 + (index.n - df + 0.5) / (df + 0.5));
}

/**
 * The candidates for one reflection, best first, before the top-k cut.
 * @param {ReturnType<typeof buildIndex>} index
 * @param {Item[]} items
 * @param {ReflectionItem} item
 * @param {number} qi index of `item` in `items`
 * @param {{ minShared: number, anchorBoost: number, k1: number, b: number }} params
 */
function rankCandidates(index, items, item, qi, params) {
	const acc = accumulateScores(index, items, item, qi, params);
	const ranked = [];
	for (const [di, a] of acc) {
		if (a.shared.size < params.minShared) continue;
		const anchors = [...a.shared].filter(isAnchor).length;
		ranked.push({
			item: items[di],
			score: a.score * (1 + params.anchorBoost * anchors),
			shared: [...a.shared],
		});
	}
	ranked.sort((x, y) => y.score - x.score || x.item.entryIndex - y.item.entryIndex);
	return ranked;
}

/**
 * BM25 score and shared tokens of every later item that shares a token with the reflection.
 * @param {ReturnType<typeof buildIndex>} index
 * @param {Item[]} items
 * @param {ReflectionItem} item
 * @param {number} qi
 * @param {{ k1: number, b: number }} params
 * @returns {Map<number, { score: number, shared: Set<string> }>}
 */
function accumulateScores(index, items, item, qi, { k1, b }) {
	const exclude = new Set(item.supportingObservationIds);
	/** @type {Map<number, { score: number, shared: Set<string> }>} */
	const acc = new Map();
	for (const t of new Set(index.docs[qi])) {
		const w = idf(index, t);
		for (const [di, tf] of index.postings.get(t) ?? []) {
			const other = items[di];
			if (other.entryIndex <= item.entryIndex || exclude.has(other.id)) continue;
			const len = index.docs[di].length;
			const s = (w * tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * len) / index.avgLen));
			if (!acc.has(di)) acc.set(di, { score: 0, shared: new Set() });
			const a = acc.get(di);
			a.score += s;
			a.shared.add(t);
		}
	}
	return acc;
}

/**
 * One prompt judges one reflection against all its candidates.
 * @param {ReflectionItem} reflection
 * @param {Item[]} candidates
 */
export function buildJudgePrompt(reflection, candidates) {
	const lines = candidates.map(
		(c, i) => `${i + 1}. (${c.kind}, ${c.timestamp ?? "time unknown"}) ${c.content.replace(/\s+/g, " ")}`,
	);
	return `You audit the long-term memory of a coding agent. An older REFLECTION was stored as a durable fact. Later, NEWER ITEMS were recorded in the same session. For each newer item, decide how it relates to the reflection.

Verdicts:
- superseded: the newer item shows the reflection's claim no longer holds now (a value, decision, plan, status or approach changed; something open is now closed; a choice was reversed or replaced).
- contradicted: the newer item shows the reflection was wrong when it was written.
- refined: the newer item adds detail or narrows the reflection, and both can be true together.
- consistent: same subject, and the newer item agrees with or repeats the reflection.
- unrelated: a different subject, or too little overlap to tell.

Judge only what the text says. A newer item on a different instance of the same kind of thing (another file, another ticket, another run) is unrelated, not superseded. When unsure between superseded and refined, choose refined.

REFLECTION (${reflection.timestamp ?? "time unknown"}):
${reflection.content.replace(/\s+/g, " ")}

NEWER ITEMS:
${lines.join("\n")}

Answer with only a JSON array, one object per newer item, in order:
[{"n": 1, "verdict": "superseded|contradicted|refined|consistent|unrelated", "reason": "at most 20 words"}]`;
}

/**
 * Parse the judge's JSON array. Missing or malformed entries come back as `null` verdicts so the
 * caller can count them instead of guessing.
 * @param {string} text
 * @param {number} count
 * @returns {Verdict[]}
 */
export function parseJudgeResponse(text, count) {
	const out = Array.from({ length: count }, () => /** @type {Verdict} */ ({ verdict: null, reason: "" }));
	const parsed = parseJsonArray(text);
	if (!parsed) return out;
	parsed.forEach((p, i) => {
		const idx = Number.isInteger(p?.n) ? p.n - 1 : i;
		if (idx < 0 || idx >= count) return;
		out[idx] = toVerdict(p);
	});
	return out;
}

/**
 * The first `[` to the last `]` of the text, parsed; `undefined` when that is not a JSON array.
 * @param {string} text
 * @returns {any[] | undefined}
 */
function parseJsonArray(text) {
	const start = text.indexOf("[");
	const end = text.lastIndexOf("]");
	if (start < 0 || end <= start) return undefined;
	try {
		const parsed = JSON.parse(text.slice(start, end + 1));
		return Array.isArray(parsed) ? parsed : undefined;
	} catch {
		return undefined;
	}
}

/**
 * One answer object. An unknown label gives a `null` verdict; a non-string reason gives "".
 * @param {any} p
 * @returns {Verdict}
 */
function toVerdict(p) {
	const verdict = typeof p?.verdict === "string" ? p.verdict.trim().toLowerCase() : "";
	return {
		verdict: VERDICTS.includes(verdict) ? verdict : null,
		reason: typeof p?.reason === "string" ? p.reason : "",
	};
}

/**
 * True when a compaction summary carried the item to the model. A summary with `[id]` lines (any
 * 12-hex marker) is matched by id only. An older summary without ids falls back to the exact content,
 * which must be at least 40 characters so that a short phrase cannot match by accident.
 * @param {string} summary
 * @param {{ id: string, content: string }} item
 */
export function summaryShows(summary, item) {
	if (ID_MARKER.test(summary)) return summary.includes(`[${item.id}]`);
	return item.content.length >= 40 && summary.includes(item.content);
}

/**
 * Exposure of one reflection, and of its first stale evidence if any, across the session's compactions.
 * A compaction after the evidence counts as WITH correction when its summary shows either (a) a stale
 * candidate recorded before it, or (b) another reflection recorded before it whose supporting
 * observations include a stale candidate.
 * @param {ReflectionItem} reflection
 * @param {{ item: Item, verdict: string, reason: string }[]} judged candidates with verdicts
 * @param {Compaction[]} compactions
 * @param {SessionLedger} ledger
 */
export function analyseReflection(reflection, judged, compactions, ledger) {
	const later = compactions.filter((c) => c.entryIndex > reflection.entryIndex);
	const shownCount = later.filter((c) => summaryShows(c.summary, reflection)).length;
	const stale = judged
		.filter((j) => STALE_VERDICTS.has(j.verdict))
		.sort((x, y) => x.item.entryIndex - y.item.entryIndex);
	const base = { reflectionId: reflection.id, shownCount, laterCompactions: later.length };
	if (stale.length === 0) return { ...base, stale: false };
	const evidence = stale[0];
	const staleIds = new Set(stale.map((s) => s.item.id));
	const revisers = ledger.reflections.filter(
		(r) => r.id !== reflection.id && r.supportingObservationIds.some((id) => staleIds.has(id)),
	);
	/** @param {Compaction} c */
	const withCorrection = (c) =>
		stale.some((s) => s.item.entryIndex < c.entryIndex && summaryShows(c.summary, s.item)) ||
		revisers.some((r) => r.entryIndex < c.entryIndex && summaryShows(c.summary, r));
	const after = later.filter((c) => c.entryIndex > evidence.item.entryIndex);
	const shownAfter = after.filter((c) => summaryShows(c.summary, reflection));
	const shownAfterWithoutCorrection = shownAfter.filter((c) => !withCorrection(c));
	return {
		...base,
		stale: true,
		verdict: evidence.verdict,
		reason: evidence.reason,
		evidenceId: evidence.item.id,
		evidenceKind: evidence.item.kind,
		evidenceDropped: evidence.item.kind === "observation" && ledger.drops.has(evidence.item.id),
		delayEntries: evidence.item.entryIndex - reflection.entryIndex,
		delayHours: hoursBetween(reflection.recordedAt, evidence.item.recordedAt),
		compactionsBeforeEvidence: later.length - after.length,
		compactionsAfterEvidence: after.length,
		shownAfterStale: shownAfter.length,
		shownAfterStaleWithoutCorrection: shownAfterWithoutCorrection.length,
		shownInLastCompaction: after.length > 0 && summaryShows(after[after.length - 1].summary, reflection),
	};
}

/**
 * Sort one session's reflections into the funnel buckets and analyse the judged ones. Each reflection
 * lands in exactly one bucket, checked in this order: duplicate (id already counted in an earlier
 * session, so not looked at again), no candidates, not sampled, not judged (no verdicts, or only null
 * verdicts), judged.
 * @param {{ name: string, ledger: SessionLedger,
 *   candidates: Map<string, { item: Item, score: number, shared: string[] }[]>, toJudge: ReflectionItem[],
 *   verdictsFor: (r: ReflectionItem, cands: { item: Item, score: number }[]) =>
 *     ({ verdict: string | null, reason: string }[] | undefined),
 *   skipIds: Set<string> }} input
 * @returns {{ counts: Counts, analyses: ReturnType<typeof analyseReflection>[], pairs: any[], staleRows: any[] }}
 */
export function auditSession({ name, ledger, candidates, toJudge, verdictsFor, skipIds }) {
	const sampled = new Set(toJudge.map((r) => r.id));
	/** @type {Counts} */
	const counts = {
		reflections: ledger.reflections.length,
		duplicates: 0,
		noCandidates: 0,
		notSampled: 0,
		notJudged: 0,
		judged: 0,
		missingVerdicts: 0,
		badLines: ledger.badLines,
	};
	const analyses = [];
	/** @type {any[]} */
	const pairs = [];
	/** @type {any[]} */
	const staleRows = [];
	for (const r of ledger.reflections) {
		const cands = candidates.get(r.id);
		const bucket = unjudgedBucket(r, cands, sampled, skipIds);
		if (bucket) {
			counts[bucket]++;
			continue;
		}
		const verdicts = verdictsFor(r, cands ?? []);
		if (!hasVerdicts(verdicts)) {
			counts.notJudged++;
			continue;
		}
		counts.judged++;
		const judgedCands = withVerdicts(cands ?? [], verdicts);
		counts.missingVerdicts += judgedCands.filter((j) => j.verdict === null).length;
		pairs.push(...judgedCands.map((j) => pairRow(name, r, j)));
		const a = analyseReflection(
			r,
			judgedCands.filter((j) => j.verdict !== null),
			ledger.compactions,
			ledger,
		);
		analyses.push(a);
		if (a.stale) staleRows.push(staleRow(name, r, cands ?? [], a));
	}
	return { counts, analyses, pairs, staleRows };
}

/**
 * The funnel bucket that takes a reflection before the judge, or `undefined` when it goes on to be judged.
 * @param {ReflectionItem} r
 * @param {unknown[] | undefined} cands
 * @param {Set<string>} sampled
 * @param {Set<string>} skipIds
 * @returns {"duplicates" | "noCandidates" | "notSampled" | undefined}
 */
function unjudgedBucket(r, cands, sampled, skipIds) {
	if (skipIds.has(r.id)) return "duplicates";
	if (!cands) return "noCandidates";
	if (!sampled.has(r.id)) return "notSampled";
	return undefined;
}

/**
 * Whether an answer has at least one usable verdict.
 * @param {Verdict[] | undefined} verdicts
 */
function hasVerdicts(verdicts) {
	return verdicts?.some((v) => v.verdict !== null);
}

/**
 * Each candidate with its verdict; a missing verdict is recorded as null.
 * @param {{ item: Item, score: number }[]} cands
 * @param {Verdict[]} verdicts
 */
function withVerdicts(cands, verdicts) {
	return cands.map((c, i) => ({
		item: c.item,
		score: c.score,
		...(verdicts[i] ?? { verdict: null, reason: "" }),
	}));
}

/**
 * One judged pair, as written to pairs.jsonl.
 * @param {string} session
 * @param {ReflectionItem} r
 * @param {{ item: Item, score: number, verdict: string | null, reason: string }} j
 */
function pairRow(session, r, j) {
	return {
		session,
		reflectionId: r.id,
		reflection: r.content,
		reflectionTime: r.timestamp,
		candidateId: j.item.id,
		candidateKind: j.item.kind,
		candidate: j.item.content,
		candidateTime: j.item.timestamp,
		score: Math.round(j.score * 100) / 100,
		verdict: j.verdict,
		reason: j.reason,
	};
}

/**
 * One stale reflection, as written to stale.jsonl; the evidence text comes from the candidate list.
 * @param {string} session
 * @param {ReflectionItem} r
 * @param {{ item: Item }[]} cands
 * @param {ReturnType<typeof analyseReflection>} a
 */
function staleRow(session, r, cands, a) {
	const evidence = cands.find((c) => c.item.id === a.evidenceId)?.item;
	return { session, reflection: r.content, evidence: evidence?.content ?? "", ...a };
}

/** The funnel keys: `reflections` equals the sum of the buckets, `badLines` is reported beside them. */
export const FUNNEL_KEYS = [
	"reflections",
	"duplicates",
	"noCandidates",
	"notSampled",
	"notJudged",
	"judged",
	"missingVerdicts",
	"badLines",
];

/**
 * Sum funnel counts, e.g. sessions into a run's "All" row.
 * @param {Counts[]} list
 * @returns {Counts}
 */
export function addCounts(...list) {
	const out = Object.fromEntries(FUNNEL_KEYS.map((k) => [k, 0]));
	for (const c of list) for (const k of FUNNEL_KEYS) out[k] += c[k];
	return /** @type {Counts} */ (out);
}

/**
 * Seeded, order-independent sample: hash each key with the seed and keep the `n` smallest.
 * @template T
 * @param {T[]} rows
 * @param {number} n
 * @param {(row: T) => string} key
 * @param {string} [seed]
 */
export function sampleStable(rows, n, key, seed = "ledger-audit") {
	return rows
		.map((row) => ({ row, h: fnv1a(`${seed}:${key(row)}`) }))
		.sort((x, y) => x.h - y.h)
		.slice(0, n)
		.map((x) => x.row);
}

/** @param {string} s */
function fnv1a(s) {
	let h = 0x811c9dc5;
	for (let i = 0; i < s.length; i++) {
		h ^= s.charCodeAt(i);
		h = Math.imul(h, 0x01000193) >>> 0;
	}
	return h;
}

/** @param {string | undefined} a @param {string | undefined} b */
function hoursBetween(a, b) {
	const ta = a ? Date.parse(a) : Number.NaN;
	const tb = b ? Date.parse(b) : Number.NaN;
	if (!Number.isFinite(ta) || !Number.isFinite(tb)) return null;
	return Math.round(((tb - ta) / 3_600_000) * 10) / 10;
}

/** @param {number[]} values */
export function median(values) {
	if (values.length === 0) return null;
	const s = [...values].sort((x, y) => x - y);
	const m = Math.floor(s.length / 2);
	return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/**
 * Reflections shown in at least one compaction summary written after them. The baseline for the
 * report: it covers all reflections, judged or not.
 * @param {ReflectionItem[]} reflections
 * @param {Compaction[]} compactions
 */
export function countEverShown(reflections, compactions) {
	return reflections.filter((r) => compactions.some((c) => c.entryIndex > r.entryIndex && summaryShows(c.summary, r)))
		.length;
}

/**
 * Totals for one session, or for a whole run when fed `addCounts` of all sessions and every analysis.
 * @param {Counts & { everShown: number, analyses: ReturnType<typeof analyseReflection>[] }} s
 */
export function summarise(s) {
	const stale = s.analyses.filter((a) => a.stale);
	/** @param {(a: any) => boolean} f */
	const count = (f) => stale.filter(f).length;
	const counted = s.judged + s.noCandidates;
	return {
		...Object.fromEntries(FUNNEL_KEYS.map((k) => [k, s[k]])),
		everShown: s.everShown,
		stale: stale.length,
		superseded: count((a) => a.verdict === "superseded"),
		contradicted: count((a) => a.verdict === "contradicted"),
		staleRate: s.judged > 0 ? stale.length / s.judged : null,
		staleRateCounted: counted > 0 ? stale.length / counted : null,
		medianDelayHours: median(stale.map((a) => a.delayHours).filter((h) => typeof h === "number")),
		medianDelayEntries: median(stale.map((a) => a.delayEntries)),
		staleWithLaterCompaction: count((a) => a.compactionsAfterEvidence > 0),
		shownAfterStale: count((a) => a.shownAfterStale > 0),
		shownAfterStaleWithoutCorrection: count((a) => a.shownAfterStaleWithoutCorrection > 0),
		staleExposures: stale.reduce((sum, a) => sum + a.shownAfterStale, 0),
		staleExposuresWithoutCorrection: stale.reduce((sum, a) => sum + a.shownAfterStaleWithoutCorrection, 0),
		shownInLastCompaction: count((a) => a.shownInLastCompaction),
		evidenceDropped: count((a) => a.evidenceDropped),
	};
}

/** @param {number | null} x */
const pct = (x) => (x === null ? "–" : `${(x * 100).toFixed(1)}%`);
/** @param {number | null} x */
const num = (x) => (x === null ? "–" : String(Math.round(x * 10) / 10));
/** @param {number} part @param {number} whole */
const of = (part, whole) => `${part} (${whole > 0 ? Math.round((part / whole) * 100) : 0}%)`;

/**
 * The markdown report.
 * @param {{ name: string, totals: ReturnType<typeof summarise> }[]} sessions
 * @param {ReturnType<typeof summarise>} all
 * @param {{ model: string, k: number, generatedAt: string, examples: { session: string, reflection: string,
 *   evidence: string, verdict: string, reason: string, delayHours: number | null, shownAfterStale: number,
 *   shownAfterStaleWithoutCorrection: number }[] }} meta
 */
export function renderReport(sessions, all, meta) {
	const row = (/** @type {string} */ name, /** @type {ReturnType<typeof summarise>} */ t) =>
		`| ${name} | ${t.reflections} | ${t.judged} | ${t.stale} | ${pct(t.staleRate)} | ${num(t.medianDelayHours)} | ${of(t.shownAfterStale, t.staleWithLaterCompaction)} | ${of(t.shownAfterStaleWithoutCorrection, t.staleWithLaterCompaction)} | ${t.staleExposures} | ${t.shownInLastCompaction} |`;
	const funnel = (/** @type {string} */ name, /** @type {ReturnType<typeof summarise>} */ t) =>
		`| ${name} | ${t.reflections} | ${t.duplicates} | ${t.noCandidates} | ${t.notSampled} | ${t.notJudged} | ${t.judged} | ${t.missingVerdicts} | ${t.badLines} |`;
	const lines = [
		"# Ledger audit: stale reflections",
		"",
		`Generated ${meta.generatedAt}. Judge: \`${meta.model}\`, top ${meta.k} candidates per reflection.`,
		"",
		"## Answer",
		"",
		`- ${of(all.stale, all.judged)} of judged reflections were later superseded or contradicted (${all.superseded} superseded, ${all.contradicted} contradicted).`,
		`- Stale share of judged and no-candidate reflections: ${of(all.stale, all.judged + all.noCandidates)}. This counts reflections no later item revisits as not stale.`,
		`- Median delay from reflection to first stale evidence: ${num(all.medianDelayHours)} h (${num(all.medianDelayEntries)} session entries).`,
		`- Of the ${all.staleWithLaterCompaction} stale reflections with a later compaction, ${of(all.shownAfterStale, all.staleWithLaterCompaction)} were still rendered in a summary after the evidence, and ${of(all.shownAfterStaleWithoutCorrection, all.staleWithLaterCompaction)} at least once without the correction. Both percentages divide by that same count.`,
		`- Stale exposures (summary renders after the evidence): ${all.staleExposures}, of which ${all.staleExposuresWithoutCorrection} without the correction.`,
		`- Stale reflections whose evidence observation was later dropped by the dropper: ${of(all.evidenceDropped, all.stale)}.`,
		`- Baseline: ${of(all.everShown, all.reflections - all.duplicates)} of unique reflections reached at least one later summary.`,
		"",
		"## Funnel",
		"",
		"| Session | Reflections | Fork duplicates | No candidates | Not sampled | Not judged | Judged | Missing verdicts | Bad lines |",
		"|---|---:|---:|---:|---:|---:|---:|---:|---:|",
		...sessions.map((s) => funnel(s.name, s.totals)),
		funnel("**All**", all),
		"",
		"## Per session",
		"",
		"Shown-after columns divide by the stale reflections with a later compaction.",
		"",
		"| Session | Reflections | Judged | Stale | Stale rate | Median delay (h) | Shown after stale | …without correction | Stale exposures | In last summary |",
		"|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
		...sessions.map((s) => row(s.name, s.totals)),
		row("**All**", all),
		"",
		"## Examples",
		"",
		"Chosen among stale reflections shown at least once without correction; not a representative sample.",
		"",
		...meta.examples.flatMap((e) => [
			`- **${e.verdict}** (${e.session}, after ${num(e.delayHours)} h; shown ${e.shownAfterStale}× after, ${e.shownAfterStaleWithoutCorrection}× without correction)`,
			`  - Reflection: ${e.reflection}`,
			`  - Later: ${e.evidence}`,
			`  - Judge: ${e.reason}`,
		]),
		"",
		"## Method",
		"",
		"- Items: every reflection and observation in the session's `om.*` ledger entries, in file order. `recordedAt` is the ledger entry's time, and a reflection's `timestamp` is that time too. An observation's `timestamp` is its own event time, which the judge sees.",
		"- Forks: a reflection id already counted in an earlier session is skipped, so history copied into a fork is counted once. Sessions are processed oldest first (by file name, which starts with the ISO start time), so a parent session comes before its fork and owns the shared reflections.",
		"- Selection: the top N (`--top`) session files of at least 100 KB, ranked by number of reflection ledger entries. With `--files`, the files given.",
		"- Candidates: BM25 over item text within the session, items from a later ledger entry only, the reflection's own supporting observations excluded, at least 2 shared tokens, score boosted per shared anchor (path, file name, identifier). No phrase patterns.",
		"- Sample: with `--max-reflections`, a hash sample (seed `ledger-audit`) of the reflections with candidates is judged; the rest count as not sampled.",
		"- Judge: one call per reflection with its candidates; `superseded` or `contradicted` makes the reflection stale, and the earliest such candidate is the evidence. Answers with no usable verdict are retried, then counted as not judged.",
		"- Delay: evidence ledger entry time minus reflection ledger entry time.",
		"- Shown: a compaction summary shows a reflection when it contains its `[id]` line or, for older summaries, its exact text (at least 40 characters). This reads what the model received, so local `reflectionsPoolMaxTokens` patches and newest-first selection are already accounted for.",
		"- Correction: a compaction after the evidence is WITH correction when its summary shows either (a) a stale candidate recorded before it, or (b) a reflection recorded before it, other than this one, whose supporting observations include a stale candidate. Otherwise it is without correction.",
		"",
		"## Limits",
		"",
		"- Only reflections that a later item revisits (at least 2 shared tokens) can be judged; the judged stale rate is conditional on that revisit.",
		"- Evidence is the earliest stale item among the top-k BM25 candidates, not among all later items, so delays can be overstated.",
		"- The judge prompt shows observation event times (model-written local time) beside reflection record times (UTC); the superseded/contradicted split is unreliable, their sum is what the report uses.",
		"- Raw messages kept after the compaction's `firstKeptEntryId` are not counted as a correction.",
		"- The judge is a small model; check the spot-check file before relying on single examples.",
		"- File order is used, not the session tree: on a branched session a later item on another branch can count as evidence.",
		"- Exposure counts compaction summaries only; reflections reached through `recall` or eviction markers are not counted.",
		"",
	];
	return lines.join("\n");
}

// --- judge plumbing (no model or file access here: the CLI passes in what it needs) -------------

/**
 * Cache lines to reuse and judge tasks still to ask. A reflection is queued once per cache key, even
 * when several sessions hold it; reflections skipped as duplicates are left out.
 * @param {{ toJudge: ReflectionItem[], skipIds: Set<string>,
 *   candidates: Map<string, { item: Item, score: number, shared: string[] }[]> }[]} sessions
 * @param {Map<string, Verdict[]>} cache
 * @param {(r: ReflectionItem, cands: any[]) => string} keyFor
 * @returns {{ cached: Map<string, Verdict[]>, tasks: { key: string, r: ReflectionItem, cands: any[] }[] }}
 */
export function planJudgeTasks(sessions, cache, keyFor) {
	/** @type {Map<string, Verdict[]>} */
	const cached = new Map();
	/** @type {{ key: string, r: ReflectionItem, cands: any[] }[]} */
	const tasks = [];
	const queued = new Set();
	const pending = sessions.flatMap((s) =>
		s.toJudge.filter((r) => !s.skipIds.has(r.id)).map((r) => ({ r, cands: s.candidates.get(r.id) ?? [] })),
	);
	for (const { r, cands } of pending) {
		const key = keyFor(r, cands);
		if (cache.has(key)) cached.set(key, /** @type {Verdict[]} */ (cache.get(key)));
		else if (!queued.has(key)) {
			queued.add(key);
			tasks.push({ key, r, cands });
		}
	}
	return { cached, tasks };
}

/**
 * Ask the judge and parse the answer. An answer with no usable verdict is retried like a network
 * error. An error marked `noRetry` is thrown at once. Gives up after `attempts` tries in total, waiting
 * 2 s, 4 s, 8 s between them.
 * @param {(prompt: string) => Promise<string>} ask one call to the model
 * @param {string} prompt
 * @param {number} count number of candidates, so the answer has that many verdicts
 * @param {{ attempts?: number, sleep?: (ms: number) => Promise<void> }} [options]
 * @returns {Promise<Verdict[]>}
 */
export async function judgeWithRetry(ask, prompt, count, { attempts = 4, sleep = delay } = {}) {
	for (let attempt = 0; ; attempt++) {
		try {
			const verdicts = parseJudgeResponse(await ask(prompt), count);
			if (verdicts.every((v) => v.verdict === null)) throw new Error("unparsable judge answer");
			return verdicts;
		} catch (err) {
			if (attempt + 1 >= attempts || /** @type {any} */ (err)?.noRetry) throw err;
			await sleep(2000 * 2 ** attempt);
		}
	}
}

/** @param {number} ms */
function delay(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * The judge's text from one streamed answer. A cut-off answer (`length`) is thrown with `noRetry`,
 * since the same prompt would be cut off again. `error` and `aborted` are retryable.
 * @param {{ stopReason: string, errorMessage?: string, content: { type: string, text?: string }[] }} res
 * @returns {string}
 */
export function answerText(res) {
	if (res.stopReason === "length") {
		throw Object.assign(new Error("judge answer cut off at maxTokens"), { noRetry: true });
	}
	if (res.stopReason === "error" || res.stopReason === "aborted") {
		throw new Error(`judge stopped: ${res.stopReason}${res.errorMessage ? ` (${res.errorMessage})` : ""}`);
	}
	return res.content
		.filter((c) => c.type === "text")
		.map((c) => c.text)
		.join("");
}

/**
 * Parse the text of one cache file. One JSON object per line, with `key` and `verdicts`. Lines that do
 * not parse, lines written under another prompt version (a missing version counts as 1), and lines
 * whose verdicts are all null are left out, so those items are asked again.
 * @param {string} text
 * @param {number} promptVersion
 * @returns {Map<string, Verdict[]>}
 */
export function parseCacheText(text, promptVersion) {
	/** @type {Map<string, Verdict[]>} */
	const cache = new Map();
	for (const line of text.split("\n")) {
		const entry = parseCacheLine(line, promptVersion);
		if (entry) cache.set(entry.key, entry.verdicts);
	}
	return cache;
}

/**
 * @param {string} line
 * @param {number} promptVersion
 * @returns {{ key: string, verdicts: Verdict[] } | undefined}
 */
function parseCacheLine(line, promptVersion) {
	if (!line) return undefined;
	try {
		const { key, verdicts, promptVersion: version } = JSON.parse(line);
		if ((version ?? 1) !== promptVersion) return undefined;
		if (verdicts.every((/** @type {Verdict} */ v) => v.verdict === null)) return undefined;
		return { key, verdicts };
	} catch {
		// A line cut by an interrupted run is asked again.
		return undefined;
	}
}

/**
 * One cache line, with a leading newline: a line cut short by a crash cannot run into the next one.
 * @param {string} key
 * @param {Verdict[]} verdicts
 */
export function cacheLine(key, verdicts) {
	return `\n${JSON.stringify({ key, promptVersion: PROMPT_VERSION, verdicts })}`;
}

/**
 * Run `worker` over every item with at most `concurrency` calls in flight. Results come back in item
 * order.
 * @template T, R
 * @param {T[]} items
 * @param {(item: T) => Promise<R>} worker
 * @param {number} concurrency
 * @returns {Promise<R[]>}
 */
export async function runPool(items, worker, concurrency) {
	/** @type {R[]} */
	const out = new Array(items.length);
	let next = 0;
	const lane = async () => {
		while (next < items.length) {
			const i = next++;
			out[i] = await worker(items[i]);
		}
	};
	await Promise.all(Array.from({ length: concurrency }, lane));
	return out;
}

/**
 * Progress for the judge run: a line to `log` after every 25 answers, and totals at the end.
 * `left` counts the answers not yet in.
 * @param {number} total
 * @param {(line: string) => void} log
 * @param {() => number} [now] ms clock, injected for tests
 */
export function createProgress(total, log, now = Date.now) {
	const started = now();
	let done = 0;
	let failed = 0;
	return {
		/** @param {boolean} ok */
		record(ok) {
			done++;
			if (!ok) failed++;
			if (done % 25 !== 0) return;
			const rate = done / ((now() - started) / 1000);
			const left = total - done;
			log(`  ${done} judged, ${left} left, ${failed} failed, ~${Math.round(left / rate / 60)} min to go`);
		},
		totals() {
			return { done, failed };
		},
	};
}

/**
 * The text of a judge failure for the log line.
 * @param {unknown} err
 */
export function errorMessage(err) {
	return err instanceof Error ? err.message : String(err);
}

// --- model spec ---------------------------------------------------------------------------------

/**
 * Split `provider/model-id`. The model id may itself contain slashes.
 * @param {string} spec
 * @returns {{ provider: string, id: string }}
 */
export function parseModelSpec(spec) {
	const slash = spec.indexOf("/");
	if (slash <= 0) throw new Error(`--model must be provider/model-id, got ${spec}`);
	return { provider: spec.slice(0, slash), id: spec.slice(slash + 1) };
}

/**
 * @template T
 * @param {T | undefined} model what the registry found
 * @param {string} spec
 * @returns {T}
 */
export function requireModel(model, spec) {
	if (!model) throw new Error(`model ${spec} not found in pi's registry`);
	return model;
}

/**
 * @param {any} auth what the registry answered for the model's credentials
 * @param {string} spec
 */
export function requireAuth(auth, spec) {
	if (!auth.ok) throw new Error(`no usable credentials for ${spec}: ${auth.error}`);
	return auth;
}

// --- session selection and naming ---------------------------------------------------------------

/**
 * Oldest first by file name: pi names start with the ISO start time, so the id part only breaks ties.
 * @param {string} a @param {string} b
 */
export function byFileName(a, b) {
	const x = basename(a);
	const y = basename(b);
	if (x < y) return -1;
	return x > y ? 1 : 0;
}

/**
 * `--Users-me-Documents-Projects-CSI-trino--/2026-10-05T08-21-…_0123abcd-….jsonl` -> `CSI-trino 2026-10-05 0123abcd`.
 * The id part keeps two sessions started on the same day apart.
 * @param {string} file
 */
export function sessionName(file) {
	const project = basename(dirname(file))
		.replace(/^-+|-+$/g, "")
		.replace(/^.*-Projects-/, "");
	const stem = basename(file, ".jsonl");
	const at = stem.indexOf("_");
	const id = (at >= 0 ? stem.slice(at + 1) : stem).slice(0, 8);
	return `${project} ${basename(file).slice(0, 10)} ${id}`;
}

/** @param {string} path */
export function isSessionFile(path) {
	return path.endsWith(".jsonl");
}

/** @param {number} bytes */
export function meetsMinSize(bytes) {
	return bytes >= MIN_SESSION_BYTES;
}

/**
 * The `top` files with the most reflection entries. Files with none are dropped; ties keep the order
 * they came in.
 * @param {{ file: string, n: number }[]} counted
 * @param {number} top
 * @returns {string[]}
 */
export function rankSessions(counted, top) {
	return counted
		.filter((c) => c.n > 0)
		.sort((a, b) => b.n - a.n)
		.slice(0, top)
		.map((c) => c.file);
}

/**
 * Count `needle` in one chunk of a file stream. `tail` is the end of the previous chunk, so a match cut
 * by a chunk boundary is still found. Returns the count and the new tail.
 * @param {string} chunk
 * @param {string} tail
 * @param {string} needle
 * @returns {{ n: number, tail: string }}
 */
export function countWithTail(chunk, tail, needle) {
	const text = tail + chunk;
	let n = 0;
	let i = text.indexOf(needle);
	while (i >= 0) {
		n++;
		i = text.indexOf(needle, i + needle.length);
	}
	return { n, tail: text.slice(-needle.length + 1) };
}

// --- session planning -----------------------------------------------------------------------------

/**
 * Per session: which reflections are forks' duplicates of an earlier session (`skipIds`), and which are
 * judged (`toJudge`: those with candidates, drawn as a stable sample when `maxReflections` is set).
 * A fork copies its parent's reflections, so each id is counted in the first session that holds it.
 * Duplicates leave before the sample is drawn, so their slots go to reflections that are counted.
 * @template {{ ledger: SessionLedger, candidates: Map<string, unknown> }} S
 * @param {S[]} parsed sessions, oldest first
 * @param {number} maxReflections
 * @returns {(S & { skipIds: Set<string>, toJudge: ReflectionItem[], duplicates: number, withCandidates: number })[]}
 */
export function planSessions(parsed, maxReflections) {
	const seenIds = new Set();
	return parsed.map((s) => {
		const skipIds = new Set(seenIds);
		for (const r of s.ledger.reflections) seenIds.add(r.id);
		const withCandidates = s.ledger.reflections.filter((r) => s.candidates.has(r.id) && !skipIds.has(r.id));
		const toJudge =
			withCandidates.length > maxReflections
				? sampleStable(withCandidates, maxReflections, (r) => r.id)
				: withCandidates;
		const duplicates = s.ledger.reflections.filter((r) => skipIds.has(r.id)).length;
		return { ...s, skipIds, toJudge, duplicates, withCandidates: withCandidates.length };
	});
}

// --- output helpers -------------------------------------------------------------------------------

/**
 * The examples section: a stable sample of stale reflections shown at least once without correction.
 * @param {any[]} staleRows
 * @param {number} [n]
 */
export function pickExamples(staleRows, n = 8) {
	return sampleStable(
		staleRows.filter((r) => r.shownAfterStaleWithoutCorrection > 0),
		n,
		(r) => r.reflectionId,
	).map((r) => ({
		session: r.session,
		reflection: r.reflection,
		evidence: r.evidence,
		verdict: r.verdict,
		reason: r.reason,
		delayHours: r.delayHours,
		shownAfterStale: r.shownAfterStale,
		shownAfterStaleWithoutCorrection: r.shownAfterStaleWithoutCorrection,
	}));
}

/**
 * 20 stale pairs plus 10 judged not stale, for a hand check of the judge.
 * @param {any[]} rows
 */
export function renderSpotCheck(rows) {
	const key = (/** @type {any} */ p) => `${p.reflectionId}:${p.candidateId}`;
	const stale = sampleStable(
		rows.filter((p) => STALE_VERDICTS.has(p.verdict)),
		20,
		key,
	);
	const notStale = sampleStable(
		rows.filter((p) => p.verdict === "consistent" || p.verdict === "refined"),
		10,
		key,
	);
	const block = (/** @type {any} */ p, /** @type {number} */ i) =>
		[
			`### ${i + 1}. ${p.verdict} (${p.session})`,
			"",
			`- Reflection \`${p.reflectionId}\` (${p.reflectionTime}): ${p.reflection}`,
			`- Later ${p.candidateKind} \`${p.candidateId}\` (${p.candidateTime}): ${p.candidate}`,
			`- Judge: ${p.reason}`,
			"- Hand verdict: ",
			"",
		].join("\n");
	return [
		"# Spot check",
		"",
		"Fill in each hand verdict; agreement on the stale set is the judge's precision.",
		"",
		"## Judged stale",
		"",
		...stale.map(block),
		"## Judged not stale (consistent or refined)",
		"",
		...notStale.map(block),
	].join("\n");
}
