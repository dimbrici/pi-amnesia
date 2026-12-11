import { describe, expect, it } from "vitest";
import {
	addCounts,
	analyseReflection,
	answerText,
	auditSession,
	buildJudgePrompt,
	byFileName,
	cacheLine,
	countEverShown,
	countWithTail,
	createProgress,
	errorMessage,
	findCandidates,
	isAnchor,
	isSessionFile,
	judgeWithRetry,
	median,
	meetsMinSize,
	PROMPT_VERSION,
	parseCacheText,
	parseJudgeResponse,
	parseModelSpec,
	parseSession,
	pickExamples,
	planJudgeTasks,
	planSessions,
	rankSessions,
	renderReport,
	renderSpotCheck,
	requireAuth,
	requireModel,
	runPool,
	sampleStable,
	sessionName,
	summarise,
	summaryShows,
	tokenize,
} from "../scripts/audit/ledger-audit-lib.mjs";

const T = (h: number) => `2026-10-01T${String(h).padStart(2, "0")}:00:00.000Z`;

function obsEntry(id: string, h: number, observations: { id: string; content: string }[]) {
	return {
		type: "custom",
		customType: "om.observations.recorded",
		id,
		timestamp: T(h),
		data: {
			coversUpToId: "x",
			observations: observations.map((o) => ({
				...o,
				timestamp: T(h),
				relevance: "high",
				sourceEntryIds: ["m1"],
				tokenCount: 5,
			})),
		},
	};
}

function reflEntry(id: string, h: number, reflections: { id: string; content: string; supporting?: string[] }[]) {
	return {
		type: "custom",
		customType: "om.reflections.recorded",
		id,
		timestamp: T(h),
		data: {
			coversUpToId: "x",
			reflections: reflections.map((r) => ({
				id: r.id,
				content: r.content,
				supportingObservationIds: r.supporting ?? [],
				tokenCount: 5,
			})),
		},
	};
}

function dropEntry(id: string, h: number, observationIds: string[]) {
	return {
		type: "custom",
		customType: "om.observations.dropped",
		id,
		timestamp: T(h),
		data: { observationIds, coversUpToId: "x" },
	};
}

function compaction(id: string, h: number, summary: string) {
	return { type: "compaction", id, timestamp: T(h), summary, firstKeptEntryId: "m1" };
}

const jsonl = (entries: unknown[]) => entries.map((e) => JSON.stringify(e)).join("\n");

describe("parseSession", () => {
	it("reads reflections, observations and compactions in file order and skips bad lines", () => {
		const text = `${jsonl([
			{ type: "message", id: "m1" },
			obsEntry("e1", 1, [{ id: "aaaaaaaaaaaa", content: "Deploy target is staging" }]),
			reflEntry("e2", 2, [{ id: "bbbbbbbbbbbb", content: "Deploys go to staging", supporting: ["aaaaaaaaaaaa"] }]),
			compaction("c1", 3, "## Reflections\n[bbbbbbbbbbbb] Deploys go to staging"),
		])}\nnot json\n`;
		const s = parseSession(text);
		expect(s.badLines).toBe(1);
		expect(s.entryCount).toBe(4);
		expect(s.items.map((i) => [i.kind, i.id, i.entryIndex])).toEqual([
			["observation", "aaaaaaaaaaaa", 1],
			["reflection", "bbbbbbbbbbbb", 2],
		]);
		expect(s.reflections[0].supportingObservationIds).toEqual(["aaaaaaaaaaaa"]);
		expect(s.reflections[0].timestamp).toBe(T(2));
		expect(s.reflections[0].recordedAt).toBe(T(2));
		expect(s.compactions).toEqual([
			{
				entryIndex: 3,
				entryId: "c1",
				timestamp: T(3),
				summary: "## Reflections\n[bbbbbbbbbbbb] Deploys go to staging",
			},
		]);
	});

	it("keeps the first occurrence of a repeated id", () => {
		const s = parseSession(
			jsonl([
				reflEntry("e1", 1, [{ id: "bbbbbbbbbbbb", content: "first" }]),
				reflEntry("e2", 2, [{ id: "bbbbbbbbbbbb", content: "second" }]),
			]),
		);
		expect(s.reflections.map((r) => r.content)).toEqual(["first"]);
	});

	it("maps each dropped observation to the first entry that dropped it", () => {
		const s = parseSession(
			jsonl([
				obsEntry("e0", 0, [{ id: "b00000000001", content: "Deploy target is staging" }]),
				dropEntry("e1", 1, ["b00000000001"]),
				dropEntry("e2", 2, ["b00000000001", "b00000000002"]),
			]),
		);
		expect([...s.drops]).toEqual([
			["b00000000001", 1],
			["b00000000002", 2],
		]);
	});
});

describe("tokenize and isAnchor", () => {
	it("drops stopwords and keeps paths and identifiers whole", () => {
		expect(tokenize("The config lives in src/runtime.ts, see compactAfterTokens.")).toEqual([
			"config",
			"lives",
			"src/runtime.ts",
			"see",
			"compactaftertokens",
		]);
	});

	it("treats paths, snake_case and words with digits as anchors", () => {
		expect(isAnchor("src/runtime.ts")).toBe(true);
		expect(isAnchor("runtime.ts")).toBe(true);
		expect(isAnchor("qp-006")).toBe(true);
		expect(isAnchor("first_kept")).toBe(true);
		expect(isAnchor("deploy")).toBe(false);
		expect(isAnchor("-")).toBe(false);
	});
});

describe("findCandidates", () => {
	const s = parseSession(
		jsonl([
			obsEntry("e1", 1, [{ id: "o00000000001", content: "QP-006 dialogue is OPEN awaiting human confirmation" }]),
			reflEntry("e2", 2, [
				{
					id: "r00000000001",
					content: "QP-006 dialogue remains OPEN awaiting human confirmation",
					supporting: ["o00000000001"],
				},
			]),
			obsEntry("e3", 3, [
				{ id: "o00000000002", content: "Human confirmed QP-006 dialogue closed" },
				{ id: "o00000000003", content: "Lunch menu changed to pasta" },
			]),
			reflEntry("e4", 4, [{ id: "r00000000002", content: "QP-006 dialogue closed after human confirmation" }]),
		]),
	);

	it("returns only later items on the same subject, never the reflection's own support", () => {
		const c = findCandidates(s.items, { k: 5 });
		expect(c.get("r00000000001")?.map((x) => x.item.id)).toEqual(["r00000000002", "o00000000002"]);
	});

	it("caps the list at k", () => {
		expect(findCandidates(s.items, { k: 1 }).get("r00000000001")).toHaveLength(1);
	});

	it("needs minShared distinct shared tokens", () => {
		expect(findCandidates(s.items, { minShared: 10 }).has("r00000000001")).toBe(false);
	});
});

describe("judge prompt and response", () => {
	const reflection = parseSession(jsonl([reflEntry("e1", 1, [{ id: "r00000000001", content: "Use  pnpm" }])]))
		.reflections[0];

	it("numbers the candidates and collapses whitespace", () => {
		const prompt = buildJudgePrompt(reflection, [
			{
				kind: "observation",
				id: "o1",
				content: "Switched to npm",
				entryIndex: 2,
				entryId: "e2",
				timestamp: T(2),
				recordedAt: T(2),
				relevance: "high",
				sourceEntryIds: [],
			},
		]);
		expect(prompt).toContain(`REFLECTION (${T(1)}):\nUse pnpm`);
		expect(prompt).toContain(`NEWER ITEMS:\n1. (observation, ${T(2)}) Switched to npm`);
	});

	it("parses a fenced JSON array, by n when given", () => {
		const text =
			'Here:\n```json\n[{"n":2,"verdict":"Superseded","reason":"moved to npm"},{"n":1,"verdict":"unrelated"}]\n```';
		expect(parseJudgeResponse(text, 2)).toEqual([
			{ verdict: "unrelated", reason: "" },
			{ verdict: "superseded", reason: "moved to npm" },
		]);
	});

	it("returns null verdicts for unknown labels and unparsable text", () => {
		expect(parseJudgeResponse('[{"n":1,"verdict":"maybe"}]', 1)).toEqual([{ verdict: null, reason: "" }]);
		expect(parseJudgeResponse("no json", 2)).toEqual([
			{ verdict: null, reason: "" },
			{ verdict: null, reason: "" },
		]);
	});
});

describe("analyseReflection", () => {
	const s = parseSession(
		jsonl([
			reflEntry("e0", 0, [{ id: "a00000000001", content: "Deploys go to staging" }]),
			compaction("c1", 1, "[a00000000001] Deploys go to staging"),
			obsEntry("e2", 2, [{ id: "b00000000009", content: "Deploys now go to production" }]),
			compaction("c3", 3, "[a00000000001] Deploys go to staging\n[b00000000009] Deploys now go to production"),
			compaction("c4", 6, "[a00000000001] Deploys go to staging"),
			compaction("c5", 7, "nothing relevant"),
		]),
	);
	const reflection = s.reflections[0];
	const evidence = s.items.find((i) => i.id === "b00000000009");
	if (!evidence) throw new Error("fixture");

	it("counts exposure after the first stale evidence, with and without the correction", () => {
		const a = analyseReflection(
			reflection,
			[{ item: evidence, verdict: "superseded", reason: "moved" }],
			s.compactions,
			s,
		);
		expect(a).toEqual({
			reflectionId: "a00000000001",
			shownCount: 3,
			laterCompactions: 4,
			stale: true,
			verdict: "superseded",
			reason: "moved",
			evidenceId: "b00000000009",
			evidenceKind: "observation",
			evidenceDropped: false,
			delayEntries: 2,
			delayHours: 2,
			compactionsBeforeEvidence: 1,
			compactionsAfterEvidence: 3,
			shownAfterStale: 2,
			shownAfterStaleWithoutCorrection: 1,
			shownInLastCompaction: false,
		});
	});

	it("is not stale when no candidate is superseded or contradicted", () => {
		const a = analyseReflection(reflection, [{ item: evidence, verdict: "refined", reason: "" }], s.compactions, s);
		expect(a).toEqual({ reflectionId: "a00000000001", shownCount: 3, laterCompactions: 4, stale: false });
	});

	it("takes the delay from ledger entry times, not from an observation's own timestamp", () => {
		const late = parseSession(
			jsonl([
				reflEntry("e0", 0, [{ id: "a00000000001", content: "Deploys go to staging" }]),
				{
					type: "custom",
					customType: "om.observations.recorded",
					id: "e5",
					timestamp: T(5),
					data: {
						coversUpToId: "x",
						observations: [
							{
								id: "b00000000009",
								content: "Deploys now go to production",
								timestamp: "2026-10-01 10:00",
								relevance: "high",
								sourceEntryIds: ["m1"],
								tokenCount: 5,
							},
						],
					},
				},
			]),
		);
		const obs = late.items.find((i) => i.id === "b00000000009");
		if (!obs) throw new Error("fixture");
		const a = analyseReflection(late.reflections[0], [{ item: obs, verdict: "superseded", reason: "" }], [], late);
		expect(a.delayHours).toBe(5);
	});

	it("counts a compaction as WITH correction when it shows a second stale candidate", () => {
		const two = parseSession(
			jsonl([
				reflEntry("e0", 0, [{ id: "a00000000001", content: "Deploys go to staging" }]),
				obsEntry("e1", 1, [{ id: "b00000000001", content: "Deploys now go to production" }]),
				obsEntry("e2", 2, [{ id: "b00000000002", content: "Deploys moved to the canary cluster" }]),
				compaction("c3", 3, "[a00000000001] Deploys go to staging\n[b00000000002] Deploys moved to the canary cluster"),
			]),
		);
		const e1 = two.items.find((i) => i.id === "b00000000001");
		const e2 = two.items.find((i) => i.id === "b00000000002");
		if (!e1 || !e2) throw new Error("fixture");
		const a = analyseReflection(
			two.reflections[0],
			[
				{ item: e1, verdict: "superseded", reason: "" },
				{ item: e2, verdict: "superseded", reason: "" },
			],
			two.compactions,
			two,
		);
		expect(a.evidenceId).toBe("b00000000001");
		expect(a.shownAfterStale).toBe(1);
		expect(a.shownAfterStaleWithoutCorrection).toBe(0);
	});

	it("counts a compaction as WITH correction when it shows a later reflection that cites the evidence", () => {
		const cited = parseSession(
			jsonl([
				reflEntry("e0", 0, [{ id: "a00000000001", content: "Deploys go to staging" }]),
				obsEntry("e1", 1, [{ id: "b00000000009", content: "Deploys now go to production" }]),
				reflEntry("e2", 2, [
					{ id: "a00000000002", content: "Production is where deploys land now", supporting: ["b00000000009"] },
				]),
				compaction(
					"c3",
					3,
					"[a00000000001] Deploys go to staging\n[a00000000002] Production is where deploys land now",
				),
			]),
		);
		const e = cited.items.find((i) => i.id === "b00000000009");
		if (!e) throw new Error("fixture");
		const a = analyseReflection(
			cited.reflections[0],
			[{ item: e, verdict: "superseded", reason: "" }],
			cited.compactions,
			cited,
		);
		expect(a.shownAfterStale).toBe(1);
		expect(a.shownAfterStaleWithoutCorrection).toBe(0);
	});

	it("reports evidenceDropped when a drop entry names the evidence observation", () => {
		const dropped = parseSession(
			jsonl([
				reflEntry("e0", 0, [{ id: "a00000000001", content: "Deploys go to staging" }]),
				obsEntry("e1", 1, [{ id: "b00000000009", content: "Deploys now go to production" }]),
				dropEntry("e2", 2, ["b00000000009"]),
			]),
		);
		const e = dropped.items.find((i) => i.id === "b00000000009");
		if (!e) throw new Error("fixture");
		const a = analyseReflection(dropped.reflections[0], [{ item: e, verdict: "superseded", reason: "" }], [], dropped);
		expect(a.evidenceDropped).toBe(true);
	});
});

describe("countEverShown", () => {
	it("counts a reflection only when a later summary shows it", () => {
		const s = parseSession(
			jsonl([
				reflEntry("e0", 0, [{ id: "a00000000001", content: "Deploys go to staging" }]),
				compaction("c1", 1, "[a00000000001] Deploys go to staging"), // shown after it was recorded
				compaction("c2", 2, "[a00000000003] Cache lives in redis"), // mentioned before r3 exists
				reflEntry("e3", 3, [{ id: "a00000000003", content: "Cache lives in redis" }]),
				reflEntry("e4", 4, [{ id: "a00000000002", content: "Lint runs on commit" }]), // never shown
			]),
		);
		expect(countEverShown(s.reflections, s.compactions)).toBe(1);
	});
});

describe("summaryShows", () => {
	const item = { id: "fedcba987654", content: "Deploys go to staging for the whole team" };

	it("matches by id only when the summary has id markers", () => {
		expect(summaryShows("[fedcba987654] short", item)).toBe(true);
		// Content is present, but the summary has id lines and this item's id is not one of them.
		expect(summaryShows(`[0123456789ab] Other item\n${item.content}`, item)).toBe(false);
	});

	it("falls back to the exact content for summaries without ids, when it is at least 40 characters", () => {
		expect(summaryShows(`- old style ${item.content}`, item)).toBe(true);
		const short = { id: "fedcba987654", content: "Deploys go to staging" };
		expect(short.content.length).toBeLessThan(40);
		expect(summaryShows(`- old style ${short.content}`, short)).toBe(false);
	});
});

describe("helpers", () => {
	it("median handles empty, odd and even lists", () => {
		expect(median([])).toBeNull();
		expect(median([3, 1, 2])).toBe(2);
		expect(median([4, 1, 2, 3])).toBe(2.5);
	});

	it("sampleStable is deterministic and independent of input order", () => {
		const rows = Array.from({ length: 50 }, (_, i) => `row${i}`);
		const a = sampleStable(rows, 5, (r) => r);
		const b = sampleStable([...rows].reverse(), 5, (r) => r);
		expect(a).toHaveLength(5);
		expect(a).toEqual(b);
	});
});

describe("auditSession", () => {
	const ledger = parseSession(
		jsonl([
			obsEntry("e0", 0, [{ id: "b00000000001", content: "QP-006 dialogue is OPEN awaiting human confirmation" }]),
			reflEntry("e1", 1, [
				{
					id: "a00000000001",
					content: "QP-006 dialogue remains OPEN awaiting human confirmation",
					supporting: ["b00000000001"],
				},
			]),
			obsEntry("e2", 2, [{ id: "b00000000002", content: "Human confirmed QP-006 dialogue closed" }]),
			reflEntry("e3", 3, [{ id: "a00000000002", content: "QP-006 dialogue closed after human confirmation" }]),
			reflEntry("e4", 4, [{ id: "a00000000003", content: "Lint runs on every commit" }]),
		]),
	);
	const candidates = findCandidates(ledger.items, { k: 5 });
	const toJudge = ledger.reflections.filter((r) => candidates.has(r.id));
	const superseded = (_r: unknown, cands: unknown[]) => cands.map(() => ({ verdict: "superseded", reason: "" }));
	const run = (over: Partial<Parameters<typeof auditSession>[0]> = {}) =>
		auditSession({ name: "s", ledger, candidates, toJudge, verdictsFor: superseded, skipIds: new Set(), ...over });
	const bucketSum = (c: ReturnType<typeof run>["counts"]) =>
		c.duplicates + c.noCandidates + c.notSampled + c.notJudged + c.judged;

	it("puts every reflection in exactly one bucket", () => {
		const { counts, analyses, pairs, staleRows } = run();
		expect(counts).toEqual({
			reflections: 3,
			duplicates: 0,
			noCandidates: 2,
			notSampled: 0,
			notJudged: 0,
			judged: 1,
			missingVerdicts: 0,
			badLines: 0,
		});
		expect(bucketSum(counts)).toBe(counts.reflections);
		expect(analyses).toHaveLength(1);
		expect(staleRows).toHaveLength(1);
		expect(pairs[0].session).toBe("s");
	});

	it("counts a skipped reflection only as a duplicate and never asks for its verdicts", () => {
		const calls: string[] = [];
		const spy = (r: { id: string }, cands: unknown[]) => {
			calls.push(r.id);
			return superseded(r, cands);
		};
		const { counts, analyses, pairs } = run({ skipIds: new Set(["a00000000001"]), verdictsFor: spy });
		expect(counts.duplicates).toBe(1);
		expect(counts.judged).toBe(0);
		expect(counts.noCandidates).toBe(2);
		expect(bucketSum(counts)).toBe(counts.reflections);
		expect(calls).toEqual([]);
		expect(analyses).toEqual([]);
		expect(pairs).toEqual([]);
	});

	it("leaves reflections outside the sample in notSampled", () => {
		const { counts } = run({ toJudge: [] });
		expect(counts.notSampled).toBe(1);
		expect(counts.judged).toBe(0);
		expect(bucketSum(counts)).toBe(counts.reflections);
	});

	it("counts reflections with no verdicts, or only null verdicts, as notJudged", () => {
		expect(run({ verdictsFor: () => undefined }).counts.notJudged).toBe(1);
		const allNull = run({ verdictsFor: (_r, cands) => cands.map(() => ({ verdict: null, reason: "" })) });
		expect(allNull.counts.notJudged).toBe(1);
		expect(allNull.counts.judged).toBe(0);
		expect(bucketSum(allNull.counts)).toBe(allNull.counts.reflections);
	});

	it("counts partly null answers as judged, with the nulls in missingVerdicts", () => {
		const cands = candidates.get("a00000000001") ?? [];
		expect(cands.length).toBeGreaterThan(1);
		const { counts, analyses } = run({
			verdictsFor: (_r, cs) => cs.map((_c, i) => ({ verdict: i === 0 ? "superseded" : null, reason: "" })),
		});
		expect(counts.judged).toBe(1);
		expect(counts.missingVerdicts).toBe(cands.length - 1);
		expect(analyses[0].stale).toBe(true);
	});
});

describe("addCounts", () => {
	it("sums every funnel count", () => {
		const a = {
			reflections: 3,
			duplicates: 1,
			noCandidates: 1,
			notSampled: 0,
			notJudged: 0,
			judged: 1,
			missingVerdicts: 0,
			badLines: 2,
		};
		const b = {
			reflections: 2,
			duplicates: 0,
			noCandidates: 0,
			notSampled: 1,
			notJudged: 0,
			judged: 1,
			missingVerdicts: 1,
			badLines: 0,
		};
		expect(addCounts(a, b)).toEqual({
			reflections: 5,
			duplicates: 1,
			noCandidates: 1,
			notSampled: 1,
			notJudged: 0,
			judged: 2,
			missingVerdicts: 1,
			badLines: 2,
		});
	});
});

describe("renderReport", () => {
	it("prints a funnel row with each session's counts", () => {
		const counts = {
			reflections: 7,
			duplicates: 1,
			noCandidates: 2,
			notSampled: 1,
			notJudged: 0,
			judged: 3,
			missingVerdicts: 0,
			badLines: 0,
		};
		const totals = summarise({ ...counts, everShown: 2, analyses: [] });
		const md = renderReport([{ name: "proj 2026-10-01 abcd1234", totals }], totals, {
			model: "m",
			k: 5,
			generatedAt: "now",
			examples: [],
		});
		expect(md).toContain(
			"| Session | Reflections | Fork duplicates | No candidates | Not sampled | Not judged | Judged | Missing verdicts | Bad lines |",
		);
		expect(md).toContain("| proj 2026-10-01 abcd1234 | 7 | 1 | 2 | 1 | 0 | 3 | 0 | 0 |");
	});

	it("divides the baseline by unique reflections, not by fork duplicates too", () => {
		const counts = {
			reflections: 7,
			duplicates: 1,
			noCandidates: 2,
			notSampled: 1,
			notJudged: 0,
			judged: 3,
			missingVerdicts: 0,
			badLines: 0,
		};
		const totals = summarise({ ...counts, everShown: 3, analyses: [] });
		const md = renderReport([{ name: "s", totals }], totals, { model: "m", k: 5, generatedAt: "now", examples: [] });
		expect(md).toContain("Baseline: 3 (50%) of unique reflections reached at least one later summary.");
		expect(md).not.toContain("Baseline: 3 (43%)");
	});
});

describe("parseSession edge cases", () => {
	it("gives a non-object JSON line an index but adds nothing for it", () => {
		const s = parseSession(
			jsonl([
				5,
				null,
				{ type: "message", id: "m1" },
				obsEntry("e3", 3, [{ id: "aaaaaaaaaaaa", content: "Deploy target is staging" }]),
			]),
		);
		expect(s.items[0].entryIndex).toBe(3);
		expect(s.entryCount).toBe(4);
		expect(s.badLines).toBe(0);
	});

	it("gives an entry without a string id the id #index, and a non-string summary becomes empty", () => {
		const s = parseSession(jsonl([{ type: "message" }, { type: "compaction", timestamp: T(1), summary: 5 }]));
		expect(s.compactions).toEqual([{ entryIndex: 1, entryId: "#1", timestamp: T(1), summary: "" }]);
	});

	it("skips reflections with a bad shape and keeps the well-formed one", () => {
		const s = parseSession(
			jsonl([
				{
					type: "custom",
					customType: "om.reflections.recorded",
					id: "e0",
					timestamp: T(0),
					data: {
						reflections: [
							{ id: "", content: "empty id" },
							{ id: "r0", content: "" },
							{ content: "no id" },
							null,
							7,
							{ id: "r1", content: "good", supportingObservationIds: "not a list" },
						],
					},
				},
			]),
		);
		expect(s.reflections.map((r) => r.id)).toEqual(["r1"]);
		expect(s.reflections[0].supportingObservationIds).toEqual([]);
	});

	it("takes an observation's own time when it has one, else the entry time, and drops non-string details", () => {
		const s = parseSession(
			jsonl([
				{
					type: "custom",
					customType: "om.observations.recorded",
					id: "e1",
					timestamp: T(2),
					data: {
						observations: [
							{ id: "o1", content: "no time", relevance: 4, sourceEntryIds: ["m1", 3] },
							{ id: "o2", content: "own time", timestamp: T(5), relevance: "high" },
						],
					},
				},
			]),
		);
		const [o1, o2] = s.items as Array<Record<string, unknown>>;
		expect(o1).toMatchObject({ timestamp: T(2), recordedAt: T(2), relevance: undefined, sourceEntryIds: ["m1"] });
		expect(o2).toMatchObject({ timestamp: T(5), recordedAt: T(2), relevance: "high" });
	});

	it("ignores other custom types and entries without data, and keeps only string drop ids", () => {
		const s = parseSession(
			jsonl([
				{ type: "custom", customType: "something.else", id: "x", data: { reflections: [] } },
				{ type: "custom", customType: "om.reflections.recorded", id: "y" },
				{ type: "custom", customType: "om.observations.dropped", id: "z", data: { observationIds: [1, "keep"] } },
			]),
		);
		expect(s.items).toEqual([]);
		expect([...s.drops]).toEqual([["keep", 2]]);
	});
});

describe("findCandidates edge cases", () => {
	it("gives candidate lists only to reflections", () => {
		const s = parseSession(jsonl([obsEntry("e0", 0, [{ id: "aaaaaaaaaaaa", content: "Deploys go to staging" }])]));
		expect(findCandidates(s.items).size).toBe(0);
	});

	it("leaves out a reflection with no later item that shares two tokens", () => {
		const s = parseSession(
			jsonl([
				reflEntry("e0", 0, [{ id: "bbbbbbbbbbbb", content: "Deploys go to staging" }]),
				obsEntry("e1", 1, [{ id: "aaaaaaaaaaaa", content: "Billing exports run monthly" }]),
			]),
		);
		expect(findCandidates(s.items).has("bbbbbbbbbbbb")).toBe(false);
	});
});

describe("parseJudgeResponse edge cases", () => {
	it("places an answer without n by its position, and ignores n out of range", () => {
		const out = parseJudgeResponse(
			'[{"verdict":"superseded","reason":"a"},{"n":9,"verdict":"consistent","reason":"b"},{"n":0,"verdict":"refined"},{"n":2,"verdict":"consistent","reason":"c"}]',
			2,
		);
		expect(out).toEqual([
			{ verdict: "superseded", reason: "a" },
			{ verdict: "consistent", reason: "c" },
		]);
	});

	it("turns a non-string reason into an empty one, and reads a label case-insensitively", () => {
		const out = parseJudgeResponse('[{"n":1,"verdict":" Refined ","reason":5}]', 1);
		expect(out).toEqual([{ verdict: "refined", reason: "" }]);
	});

	it("gives null verdicts for entries that are not objects, and for text without an array", () => {
		expect(parseJudgeResponse("[null]", 1)).toEqual([{ verdict: null, reason: "" }]);
		expect(parseJudgeResponse('{"verdict":"superseded"}', 1)).toEqual([{ verdict: null, reason: "" }]);
	});
});

/** Throws its argument's error, or fails the test when nothing is thrown. */
function thrown(fn: () => unknown): Error & Record<string, unknown> {
	try {
		fn();
	} catch (err) {
		return err as Error & Record<string, unknown>;
	}
	throw new Error("expected a throw");
}

describe("judgeWithRetry", () => {
	const valid = '[{"n":1,"verdict":"superseded","reason":"x"}]';
	const noSleep = async () => {};

	it("returns the verdicts on the first good answer, without waiting", async () => {
		let calls = 0;
		let sleeps = 0;
		const out = await judgeWithRetry(
			async () => {
				calls++;
				return valid;
			},
			"p",
			1,
			{ sleep: async () => void sleeps++ },
		);
		expect(out).toEqual([{ verdict: "superseded", reason: "x" }]);
		expect(calls).toBe(1);
		expect(sleeps).toBe(0);
	});

	it("retries an unparsable answer, waiting 2 s first", async () => {
		const answers = ["nope", valid];
		const waits: number[] = [];
		const out = await judgeWithRetry(async () => answers.shift() as string, "p", 1, {
			sleep: async (ms) => void waits.push(ms),
		});
		expect(out[0].verdict).toBe("superseded");
		expect(waits).toEqual([2000]);
	});

	it("retries an error that is not marked noRetry", async () => {
		const answers: Array<Error | string> = [new Error("network"), valid];
		const out = await judgeWithRetry(
			async () => {
				const next = answers.shift() as Error | string;
				if (next instanceof Error) throw next;
				return next;
			},
			"p",
			1,
			{ sleep: noSleep },
		);
		expect(out[0].verdict).toBe("superseded");
	});

	it("throws at once when the error is marked noRetry", async () => {
		let calls = 0;
		const ask = async () => {
			calls++;
			throw Object.assign(new Error("cut off"), { noRetry: true });
		};
		await expect(judgeWithRetry(ask, "p", 1, { sleep: noSleep })).rejects.toThrow("cut off");
		expect(calls).toBe(1);
	});

	it("gives up after four tries, waiting 2, 4 and 8 s", async () => {
		let calls = 0;
		const waits: number[] = [];
		const ask = async () => {
			calls++;
			return "nope";
		};
		await expect(judgeWithRetry(ask, "p", 1, { sleep: async (ms) => void waits.push(ms) })).rejects.toThrow(
			"unparsable judge answer",
		);
		expect(calls).toBe(4);
		expect(waits).toEqual([2000, 4000, 8000]);
	});

	it("honours a custom attempts count", async () => {
		let calls = 0;
		await expect(
			judgeWithRetry(
				async () => {
					calls++;
					return "nope";
				},
				"p",
				1,
				{ attempts: 2, sleep: noSleep },
			),
		).rejects.toThrow();
		expect(calls).toBe(2);
	});
});

describe("answerText", () => {
	it("throws a noRetry error when the answer was cut off at the token limit", () => {
		const err = thrown(() => answerText({ stopReason: "length", content: [] }));
		expect(err.message).toBe("judge answer cut off at maxTokens");
		expect(err.noRetry).toBe(true);
	});

	it("throws a retryable error for a failed answer, with its message", () => {
		const err = thrown(() => answerText({ stopReason: "error", errorMessage: "rate limit", content: [] }));
		expect(err.message).toBe("judge stopped: error (rate limit)");
		expect(err.noRetry).toBeUndefined();
	});

	it("names an aborted answer without a message", () => {
		expect(thrown(() => answerText({ stopReason: "aborted", content: [] })).message).toBe("judge stopped: aborted");
	});

	it("joins the text parts of a finished answer and skips other parts", () => {
		const text = answerText({
			stopReason: "stop",
			content: [
				{ type: "thinking", text: "hmm" },
				{ type: "text", text: "[{" },
				{ type: "text", text: "]" },
			],
		});
		expect(text).toBe("[{]");
	});
});

describe("parseCacheText", () => {
	const text = [
		"",
		'{"key":"a","promptVersion":1,"verdicts":[{"verdict":"superseded","reason":"r"}]}',
		"not json",
		'{"key":"b","promptVersion":2,"verdicts":[{"verdict":"consistent","reason":""}]}',
		'{"key":"c","promptVersion":1,"verdicts":[{"verdict":null,"reason":""}]}',
		'{"key":"d","verdicts":[{"verdict":"refined","reason":"legacy"}]}',
		'{"key":"e"}',
		"null",
	].join("\n");

	it("keeps good lines of this prompt version and drops bad, empty and all-null ones", () => {
		const cache = parseCacheText(text, 1);
		expect([...cache.keys()]).toEqual(["a", "d"]);
		expect(cache.get("d")).toEqual([{ verdict: "refined", reason: "legacy" }]);
	});

	it("keeps only the lines of the requested prompt version", () => {
		expect([...parseCacheText(text, 2).keys()]).toEqual(["b"]);
	});

	it("reads back a line written by cacheLine", () => {
		const verdicts = [{ verdict: "consistent", reason: "same" }];
		expect(cacheLine("k", verdicts).startsWith("\n")).toBe(true);
		expect(parseCacheText(cacheLine("k", verdicts), PROMPT_VERSION).get("k")).toEqual(verdicts);
	});
});

describe("planJudgeTasks", () => {
	const refl = (id: string) =>
		({
			kind: "reflection",
			id,
			content: id,
			entryIndex: 0,
			entryId: "e",
			timestamp: undefined,
			recordedAt: undefined,
			supportingObservationIds: [],
		}) as never;
	const cand = { item: { id: "o1" }, score: 1, shared: [] } as never;
	const keyFor = (r: { id: string }, cands: unknown[]) => `${r.id}:${cands.length}`;

	it("reuses cached answers, queues each key once and leaves out skipped duplicates", () => {
		const sessions = [
			{
				toJudge: [refl("a"), refl("b"), refl("c"), refl("d")],
				skipIds: new Set(["b"]),
				candidates: new Map([
					["a", [cand]],
					["c", [cand]],
				]),
			},
			{ toJudge: [refl("a")], skipIds: new Set<string>(), candidates: new Map([["a", [cand]]]) },
		];
		const verdict = [{ verdict: "consistent", reason: "" }];
		const plan = planJudgeTasks(sessions as never, new Map([["c:1", verdict as never]]), keyFor);
		expect([...plan.cached.keys()]).toEqual(["c:1"]);
		expect(plan.tasks.map((t) => t.key)).toEqual(["a:1", "d:0"]);
		expect(plan.tasks[1].cands).toEqual([]);
	});
});

describe("runPool", () => {
	it("runs every item with at most `concurrency` in flight, and returns results in item order", async () => {
		let inFlight = 0;
		let maxInFlight = 0;
		const out = await runPool(
			[1, 2, 3, 4, 5],
			async (x: number) => {
				inFlight++;
				maxInFlight = Math.max(maxInFlight, inFlight);
				await new Promise((resolve) => setTimeout(resolve, 1));
				inFlight--;
				return x * 10;
			},
			2,
		);
		expect(out).toEqual([10, 20, 30, 40, 50]);
		expect(maxInFlight).toBe(2);
	});
});

describe("createProgress", () => {
	it("logs every 25 answers with the rate and the time left, and totals the outcomes", () => {
		const lines: string[] = [];
		let now = 0;
		const progress = createProgress(
			100,
			(line) => lines.push(line),
			() => now,
		);
		now = 60_000;
		for (let i = 0; i < 25; i++) progress.record(i !== 0);
		expect(lines).toEqual(["  25 judged, 75 left, 1 failed, ~3 min to go"]);
		for (let i = 0; i < 24; i++) progress.record(true);
		expect(lines).toHaveLength(1);
		expect(progress.totals()).toEqual({ done: 49, failed: 1 });
	});

	it("gives the text of an error for the log", () => {
		expect(errorMessage(new Error("boom"))).toBe("boom");
		expect(errorMessage("plain")).toBe("plain");
	});
});

describe("model spec and registry checks", () => {
	it("splits provider from model id at the first slash", () => {
		expect(parseModelSpec("github-copilot/claude-haiku-5.5")).toEqual({
			provider: "github-copilot",
			id: "claude-haiku-5.5",
		});
		expect(parseModelSpec("openrouter/anthropic/claude-x")).toEqual({
			provider: "openrouter",
			id: "anthropic/claude-x",
		});
	});

	it("throws on a spec with no provider", () => {
		expect(() => parseModelSpec("claude-haiku")).toThrow("--model must be provider/model-id, got claude-haiku");
		expect(() => parseModelSpec("/claude-haiku")).toThrow("--model must be provider/model-id");
	});

	it("returns the model it was given, and throws when there is none", () => {
		expect(requireModel({ id: "m" }, "p/m")).toEqual({ id: "m" });
		expect(() => requireModel(undefined, "p/m")).toThrow("model p/m not found in pi's registry");
	});

	it("returns usable credentials, and throws with the reason when there are none", () => {
		expect(requireAuth({ ok: true }, "p/m")).toEqual({ ok: true });
		expect(() => requireAuth({ ok: false, error: "no key" }, "p/m")).toThrow("no usable credentials for p/m: no key");
	});
});

describe("session selection helpers", () => {
	it("sorts session files by name, oldest first", () => {
		const files = ["/s/2026-10-05T01-a.jsonl", "/s/2026-09-01T01-b.jsonl"];
		expect([...files].sort(byFileName)).toEqual(["/s/2026-09-01T01-b.jsonl", "/s/2026-10-05T01-a.jsonl"]);
		expect(byFileName("/a/x.jsonl", "/b/x.jsonl")).toBe(0);
	});

	it("names a session by project, day and the first eight characters of its id", () => {
		expect(
			sessionName("/h/.pi/sessions/--Users-me-Documents-Projects-CSI-trino--/2026-10-05T08-21-00_0123abcd-ef.jsonl"),
		).toBe("CSI-trino 2026-10-05 0123abcd");
	});

	it("uses the file stem for the id when there is no underscore", () => {
		expect(sessionName("/h/sessions/--Users-me-Documents-Projects-orch--/2026-10-05T08-21-00.jsonl")).toBe(
			"orch 2026-10-05 2026-10-",
		);
	});

	it("keeps .jsonl files and files of at least 100 KB", () => {
		expect(isSessionFile("/s/a.jsonl")).toBe(true);
		expect(isSessionFile("/s/a.json")).toBe(false);
		expect(meetsMinSize(99_999)).toBe(false);
		expect(meetsMinSize(100_000)).toBe(true);
	});

	it("ranks by reflection count, drops files with none, keeps walk order on ties", () => {
		expect(
			rankSessions(
				[
					{ file: "a", n: 0 },
					{ file: "b", n: 2 },
					{ file: "c", n: 5 },
					{ file: "d", n: 2 },
				],
				2,
			),
		).toEqual(["c", "b"]);
		expect(
			rankSessions(
				[
					{ file: "a", n: 2 },
					{ file: "b", n: 2 },
				],
				5,
			),
		).toEqual(["a", "b"]);
	});

	it("counts a needle across chunk boundaries using the tail of the previous chunk", () => {
		const first = countWithTail("xxab", "", "abc");
		expect(first).toEqual({ n: 0, tail: "ab" });
		expect(countWithTail("cyy", first.tail, "abc")).toEqual({ n: 1, tail: "yy" });
		expect(countWithTail("abcabc", "", "abc")).toEqual({ n: 2, tail: "bc" });
	});
});

describe("planSessions", () => {
	const r = (id: string) => ({ id });
	const parsed = (ids: string[], candidateIds: string[]) => ({
		name: ids.join(""),
		ledger: { reflections: ids.map(r) },
		candidates: new Map(candidateIds.map((id) => [id, []])),
	});

	it("skips reflections already counted in an earlier session, and counts them as duplicates", () => {
		const plan = planSessions(
			[parsed(["a", "b"], ["a", "b"]), parsed(["a", "c"], ["a", "c"])],
			Number.POSITIVE_INFINITY,
		);
		expect(plan[0]).toMatchObject({ duplicates: 0, withCandidates: 2 });
		expect(plan[0].toJudge.map((x) => x.id)).toEqual(["a", "b"]);
		expect([...plan[1].skipIds]).toEqual(["a", "b"]);
		expect(plan[1]).toMatchObject({ duplicates: 1, withCandidates: 1 });
		expect(plan[1].toJudge.map((x) => x.id)).toEqual(["c"]);
	});

	it("draws a stable sample of at most maxReflections", () => {
		const [only] = planSessions([parsed(["a", "b", "c"], ["a", "b", "c"])], 1);
		expect(only.toJudge).toHaveLength(1);
		expect(only.withCandidates).toBe(3);
	});
});

describe("output helpers", () => {
	it("picks examples among stale reflections shown after the correction-free exposure", () => {
		const rows = [
			{ reflectionId: "r1", shownAfterStaleWithoutCorrection: 0, session: "s", reflection: "R1", evidence: "E1" },
			{
				reflectionId: "r2",
				shownAfterStaleWithoutCorrection: 1,
				shownAfterStale: 3,
				session: "s",
				reflection: "R2",
				evidence: "E2",
				verdict: "superseded",
				reason: "because",
				delayHours: 2,
				extra: "dropped",
			},
		];
		expect(pickExamples(rows)).toEqual([
			{
				session: "s",
				reflection: "R2",
				evidence: "E2",
				verdict: "superseded",
				reason: "because",
				delayHours: 2,
				shownAfterStale: 3,
				shownAfterStaleWithoutCorrection: 1,
			},
		]);
	});

	it("writes the spot-check blocks for stale and not-stale pairs", () => {
		const md = renderSpotCheck([
			{
				verdict: "superseded",
				session: "s",
				reflectionId: "r",
				candidateId: "c",
				reflectionTime: "t1",
				candidateTime: "t2",
				reflection: "R",
				candidate: "C",
				candidateKind: "observation",
				reason: "why",
			},
		]);
		expect(md).toContain("### 1. superseded (s)");
		expect(md).toContain("- Reflection `r` (t1): R");
		expect(md).toContain("- Later observation `c` (t2): C");
		expect(md).toContain("## Judged not stale (consistent or refined)");
	});
});

describe("tokenize boundaries", () => {
	it("keeps two-character tokens and drops single characters", () => {
		expect(tokenize("x qp")).toEqual(["qp"]);
	});

	it("drops numbers of one or two digits and keeps numbers of three", () => {
		expect(tokenize("7 12 345 ab")).toEqual(["345", "ab"]);
	});
});

describe("parseSession ledger shapes", () => {
	it("skips observation and drop entries that carry no data, and keeps reading after them", () => {
		const s = parseSession(
			jsonl([
				{ type: "custom", customType: "om.observations.recorded", id: "e0", timestamp: T(0) },
				{ type: "custom", customType: "om.observations.dropped", id: "e1", timestamp: T(1) },
				obsEntry("e2", 2, [{ id: "aaaaaaaaaaaa", content: "Deploy target is staging" }]),
			]),
		);
		expect(s.items.map((i) => i.id)).toEqual(["aaaaaaaaaaaa"]);
		expect(s.drops.size).toBe(0);
		expect(s.entryCount).toBe(3);
	});

	it("keeps items whose id or content is a single character", () => {
		const s = parseSession(
			jsonl([
				obsEntry("e0", 0, [
					{ id: "a", content: "single character id" },
					{ id: "bbbbbbbbbbbb", content: "x" },
				]),
			]),
		);
		expect(s.items.map((i) => i.id)).toEqual(["a", "bbbbbbbbbbbb"]);
	});
});

describe("findCandidates scores", () => {
	// Four entries. Tokens: R "alpha beta", X "alpha gamma", Y "alpha beta delta", Z "beta beta".
	// n = 4, average length 2.25, df(alpha) = df(beta) = 3, so idf = ln(1 + 1.5 / 3.5) for both.
	const items = parseSession(
		jsonl([
			reflEntry("e0", 0, [{ id: "R", content: "alpha beta" }]),
			obsEntry("e1", 1, [{ id: "X", content: "alpha gamma" }]),
			obsEntry("e2", 2, [{ id: "Y", content: "alpha beta delta" }]),
			obsEntry("e3", 3, [{ id: "Z", content: "beta beta" }]),
		]),
	).items;
	const ids = (list: { item: { id: string } }[] = []) => list.map((c) => c.item.id);

	it("scores the one candidate that shares two tokens with its BM25 value", () => {
		const c = findCandidates(items).get("R") ?? [];
		expect(c).toHaveLength(1);
		expect(c[0].item.id).toBe("Y");
		expect(c[0].score).toBeCloseTo(0.6277479, 6);
		expect(c[0].shared).toEqual(["alpha", "beta"]);
	});

	it("ranks candidates by score, best first, and scores each one", () => {
		const c = findCandidates(items, { minShared: 1 }).get("R") ?? [];
		expect(ids(c)).toEqual(["Y", "Z", "X"]);
		expect(c[0].score).toBeCloseTo(0.6277479, 6);
		expect(c[1].score).toBeCloseTo(0.5062483, 6);
		expect(c[2].score).toBeCloseTo(0.3736595, 6);
	});

	it("keeps a candidate that shares exactly minShared tokens, and drops one that shares fewer", () => {
		expect(ids(findCandidates(items, { minShared: 2 }).get("R"))).toEqual(["Y"]);
		expect(findCandidates(items, { minShared: 3 }).has("R")).toBe(false);
	});

	it("lets k1 and b change the score: k1 = 0 leaves only the idf, b = 1 normalises by length", () => {
		expect(findCandidates(items, { k1: 0 }).get("R")?.[0].score).toBeCloseTo(0.7133499, 6);
		expect(findCandidates(items, { b: 1 }).get("R")?.[0].score).toBeCloseTo(0.6036038, 6);
	});
});

describe("findCandidates anchor boost", () => {
	const items = parseSession(
		jsonl([
			reflEntry("e0", 0, [{ id: "R", content: "Retry lives in src/runtime.ts and config/loader.ts" }]),
			obsEntry("e1", 1, [{ id: "Y", content: "src/runtime.ts config/loader.ts" }]),
		]),
	).items;
	const scoreWith = (anchorBoost?: number) => findCandidates(items, { anchorBoost }).get("R")?.[0].score ?? Number.NaN;

	it("multiplies the score by one plus the boost for each shared anchor, 0.5 by default", () => {
		const base = scoreWith(0);
		expect(scoreWith(0.5)).toBeCloseTo(base * 2, 9);
		expect(scoreWith(1)).toBeCloseTo(base * 3, 9);
		expect(scoreWith()).toBeCloseTo(base * 2, 9);
	});
});

describe("findCandidates tie order", () => {
	// R "alpha beta"; W (entry 1) "beta delta"; Y (entry 2) "alpha gamma". df(alpha) = df(beta) = 2 and every
	// item has length 2, so W and Y score exactly the same. Y is found first through the token "alpha".
	const items = parseSession(
		jsonl([
			reflEntry("e0", 0, [{ id: "R", content: "alpha beta" }]),
			obsEntry("e1", 1, [{ id: "W", content: "beta delta" }]),
			obsEntry("e2", 2, [{ id: "Y", content: "alpha gamma" }]),
		]),
	).items;

	it("orders equal scores by entry, earliest first", () => {
		const c = findCandidates(items, { minShared: 1 }).get("R") ?? [];
		expect(c.map((x) => x.item.id)).toEqual(["W", "Y"]);
		expect(c[0].score).toBe(c[1].score);
	});
});

describe("buildJudgePrompt numbering and time labels", () => {
	const reflection = parseSession(jsonl([reflEntry("e1", 1, [{ id: "r00000000001", content: "Use pnpm" }])]))
		.reflections[0];
	const cand = (id: string, content: string, timestamp: string | undefined) => ({
		kind: "observation",
		id,
		content,
		entryIndex: 2,
		entryId: "e2",
		timestamp,
		recordedAt: T(2),
		relevance: undefined,
		sourceEntryIds: [],
	});

	it("numbers the candidates from 1, in order", () => {
		const prompt = buildJudgePrompt(reflection, [
			cand("o1", "Switched to npm", T(2)),
			cand("o2", "Lockfile regenerated", T(3)),
		]);
		expect(prompt).toContain(
			`NEWER ITEMS:\n1. (observation, ${T(2)}) Switched to npm\n2. (observation, ${T(3)}) Lockfile regenerated\n\nAnswer`,
		);
	});

	it("writes 'time unknown' for a missing timestamp, and an empty timestamp as empty", () => {
		const missing = buildJudgePrompt({ ...reflection, timestamp: undefined }, [cand("o1", "x y", undefined)]);
		expect(missing).toContain("REFLECTION (time unknown):");
		expect(missing).toContain("1. (observation, time unknown) x y");
		const empty = buildJudgePrompt({ ...reflection, timestamp: "" }, [cand("o1", "x y", "")]);
		expect(empty).toContain("REFLECTION ():");
		expect(empty).toContain("1. (observation, ) x y");
	});
});

describe("judge answers by position and retry", () => {
	it("ignores an answer numbered past the last candidate", () => {
		expect(
			parseJudgeResponse(
				'[{"n":1,"verdict":"consistent","reason":"a"},{"n":3,"verdict":"superseded","reason":"b"}]',
				2,
			),
		).toEqual([
			{ verdict: "consistent", reason: "a" },
			{ verdict: null, reason: "" },
		]);
	});

	it("retries a thrown value that is not an Error, and rethrows it when the tries run out", async () => {
		let calls = 0;
		const ask = async (): Promise<string> => {
			calls++;
			throw undefined;
		};
		await expect(judgeWithRetry(ask, "p", 1, { attempts: 2, sleep: async () => {} })).rejects.toBeUndefined();
		expect(calls).toBe(2);
	});

	it("reads only the cache lines of this prompt version, and asks again for version 0", () => {
		const zero = '{"key":"z","promptVersion":0,"verdicts":[{"verdict":"consistent","reason":""}]}';
		expect([...parseCacheText(zero, 1).keys()]).toEqual([]);
	});
});

describe("auditSession rows and pair scores", () => {
	const ledger = parseSession(
		jsonl([
			obsEntry("e0", 0, [{ id: "b00000000001", content: "QP-006 dialogue is OPEN awaiting human confirmation" }]),
			reflEntry("e1", 1, [
				{
					id: "a00000000001",
					content: "QP-006 dialogue remains OPEN awaiting human confirmation",
					supporting: ["b00000000001"],
				},
			]),
			obsEntry("e2", 2, [{ id: "b00000000002", content: "Human confirmed QP-006 dialogue closed" }]),
			reflEntry("e3", 3, [{ id: "a00000000002", content: "QP-006 dialogue closed after human confirmation" }]),
		]),
	);
	const candidates = findCandidates(ledger.items, { k: 5 });
	const toJudge = ledger.reflections.filter((r) => candidates.has(r.id));
	const superseded = (_r: unknown, cands: unknown[]) => cands.map(() => ({ verdict: "superseded", reason: "" }));
	const run = (over: Partial<Parameters<typeof auditSession>[0]> = {}) =>
		auditSession({ name: "s", ledger, candidates, toJudge, verdictsFor: superseded, skipIds: new Set(), ...over });

	it("gives a stale row the text of its earliest stale candidate", () => {
		const { staleRows } = run();
		expect(staleRows).toHaveLength(1);
		expect(staleRows[0]).toMatchObject({
			session: "s",
			reflection: "QP-006 dialogue remains OPEN awaiting human confirmation",
			evidence: "Human confirmed QP-006 dialogue closed",
			verdict: "superseded",
		});
	});

	it("rounds each pair's score to two decimals", () => {
		const later = ledger.items[2];
		const fake = new Map([["a00000000001", [{ item: later, score: 1.23456, shared: [] }]]]);
		const { pairs } = run({ candidates: fake });
		expect(pairs).toHaveLength(1);
		expect(pairs[0]).toMatchObject({ reflectionId: "a00000000001", candidateId: "b00000000002", score: 1.23 });
	});
});

describe("analyseReflection corrections, delays and evidence", () => {
	const itemOf = (ledger: ReturnType<typeof parseSession>, id: string) => {
		const found = ledger.items.find((i) => i.id === id);
		if (!found) throw new Error("fixture");
		return found;
	};

	it("counts the delay in entries from the reflection's own entry, not from the start of the file", () => {
		const s = parseSession(
			jsonl([
				{ type: "message", id: "m0" },
				reflEntry("e1", 1, [{ id: "a00000000001", content: "Deploys go to staging" }]),
				{ type: "message", id: "m2" },
				{ type: "message", id: "m3" },
				obsEntry("e4", 4, [{ id: "b00000000009", content: "Deploys now go to production" }]),
			]),
		);
		const obs = itemOf(s, "b00000000009");
		const a = analyseReflection(s.reflections[0], [{ item: obs, verdict: "superseded", reason: "" }], [], s);
		expect(a).toMatchObject({ delayEntries: 3, delayHours: 3 });
	});

	it("takes the earliest stale candidate as the evidence, whatever order the judged list is in", () => {
		const s = parseSession(
			jsonl([
				reflEntry("e0", 0, [{ id: "a00000000001", content: "Deploys go to staging" }]),
				obsEntry("e1", 1, [{ id: "b00000000001", content: "Deploys now go to production" }]),
				obsEntry("e2", 2, [{ id: "b00000000002", content: "Deploys moved to the canary cluster" }]),
			]),
		);
		const a = analyseReflection(
			s.reflections[0],
			[
				{ item: itemOf(s, "b00000000002"), verdict: "contradicted", reason: "later" },
				{ item: itemOf(s, "b00000000001"), verdict: "superseded", reason: "earlier" },
			],
			[],
			s,
		);
		expect(a).toMatchObject({ evidenceId: "b00000000001", verdict: "superseded", reason: "earlier" });
	});

	it("reports the last compaction as showing the reflection when it is the only one after the evidence", () => {
		const s = parseSession(
			jsonl([
				reflEntry("e0", 0, [{ id: "a00000000001", content: "Deploys go to staging" }]),
				obsEntry("e1", 1, [{ id: "b00000000009", content: "Deploys now go to production" }]),
				compaction("c2", 2, "[a00000000001] Deploys go to staging"),
			]),
		);
		const a = analyseReflection(
			s.reflections[0],
			[{ item: itemOf(s, "b00000000009"), verdict: "superseded", reason: "" }],
			s.compactions,
			s,
		);
		expect(a).toMatchObject({ compactionsAfterEvidence: 1, shownAfterStale: 1, shownInLastCompaction: true });
	});

	it("does not count a later reflection as a correction when it does not cite the stale evidence", () => {
		const s = parseSession(
			jsonl([
				reflEntry("e0", 0, [{ id: "a00000000001", content: "Deploys go to staging" }]),
				obsEntry("e1", 1, [{ id: "b00000000009", content: "Deploys now go to production" }]),
				reflEntry("e2", 2, [{ id: "a00000000002", content: "Lint runs on every commit" }]),
				compaction("c3", 3, "[a00000000001] Deploys go to staging\n[a00000000002] Lint runs on every commit"),
			]),
		);
		const a = analyseReflection(
			s.reflections[0],
			[{ item: itemOf(s, "b00000000009"), verdict: "superseded", reason: "" }],
			s.compactions,
			s,
		);
		expect(a).toMatchObject({ shownAfterStale: 1, shownAfterStaleWithoutCorrection: 1 });
	});

	it("does not count a compaction as a correction when the citing reflection was recorded after it", () => {
		const s = parseSession(
			jsonl([
				reflEntry("e0", 0, [{ id: "a00000000001", content: "Deploys go to staging" }]),
				obsEntry("e1", 1, [{ id: "b00000000009", content: "Deploys now go to production" }]),
				compaction("c2", 2, "[a00000000001] Deploys go to staging\n[a00000000002] Production is where deploys land"),
				reflEntry("e3", 3, [
					{ id: "a00000000002", content: "Production is where deploys land", supporting: ["b00000000009"] },
				]),
			]),
		);
		const a = analyseReflection(
			s.reflections[0],
			[{ item: itemOf(s, "b00000000009"), verdict: "superseded", reason: "" }],
			s.compactions,
			s,
		);
		expect(a).toMatchObject({ shownAfterStale: 1, shownAfterStaleWithoutCorrection: 1 });
	});

	it("gives the delay in hours to one decimal, and null when a time is missing", () => {
		const s = parseSession(
			jsonl([
				{
					type: "custom",
					customType: "om.reflections.recorded",
					id: "e0",
					timestamp: "2026-10-01T10:00:00.000Z",
					data: { reflections: [{ id: "a00000000001", content: "Deploys go to staging" }] },
				},
				{
					type: "custom",
					customType: "om.observations.recorded",
					id: "e1",
					timestamp: "2026-10-01T11:40:00.000Z",
					data: { observations: [{ id: "b00000000009", content: "Deploys now go to production" }] },
				},
				{
					type: "custom",
					customType: "om.observations.recorded",
					id: "e2",
					data: { observations: [{ id: "b00000000010", content: "Deploys moved to the canary cluster" }] },
				},
			]),
		);
		const r = s.reflections[0];
		const timed = analyseReflection(r, [{ item: itemOf(s, "b00000000009"), verdict: "superseded", reason: "" }], [], s);
		expect(timed.delayHours).toBe(1.7);
		const untimed = analyseReflection(
			r,
			[{ item: itemOf(s, "b00000000010"), verdict: "superseded", reason: "" }],
			[],
			s,
		);
		expect(untimed.delayHours).toBeNull();
	});
});

describe("summarise and the report figures", () => {
	const analysis = (over: Record<string, unknown>) => ({
		reflectionId: "r",
		shownCount: 0,
		laterCompactions: 0,
		stale: true,
		verdict: "superseded",
		reason: "",
		evidenceId: "e",
		evidenceKind: "observation",
		evidenceDropped: false,
		delayEntries: 1,
		delayHours: 1,
		compactionsBeforeEvidence: 0,
		compactionsAfterEvidence: 0,
		shownAfterStale: 0,
		shownAfterStaleWithoutCorrection: 0,
		shownInLastCompaction: false,
		...over,
	});
	const zero = {
		reflections: 0,
		duplicates: 0,
		noCandidates: 0,
		notSampled: 0,
		notJudged: 0,
		judged: 0,
		missingVerdicts: 0,
		badLines: 0,
	};
	const counts = {
		reflections: 8,
		duplicates: 1,
		noCandidates: 1,
		notSampled: 0,
		notJudged: 1,
		judged: 5,
		missingVerdicts: 2,
		badLines: 1,
	};
	// One not-stale reflection and four stale ones: B and D superseded, C and E contradicted or superseded.
	const analyses = [
		{ reflectionId: "n1", shownCount: 0, laterCompactions: 0, stale: false },
		analysis({
			reflectionId: "B",
			verdict: "superseded",
			delayHours: 2.5,
			delayEntries: 3,
			compactionsAfterEvidence: 2,
			shownAfterStale: 2,
			shownAfterStaleWithoutCorrection: 1,
			shownInLastCompaction: true,
			evidenceDropped: true,
		}),
		analysis({ reflectionId: "C", verdict: "contradicted", delayHours: null, delayEntries: 5 }),
		analysis({
			reflectionId: "D",
			verdict: "superseded",
			delayHours: 6,
			delayEntries: 1,
			compactionsAfterEvidence: 1,
			shownAfterStale: 1,
		}),
		analysis({
			reflectionId: "E",
			verdict: "superseded",
			delayHours: null,
			delayEntries: 4,
			compactionsAfterEvidence: 2,
		}),
	];
	const meta = { model: "m", k: 5, generatedAt: "now", examples: [] };

	it("totals a mixed session field by field", () => {
		expect(summarise({ ...counts, everShown: 4, analyses })).toEqual({
			...counts,
			everShown: 4,
			stale: 4,
			superseded: 3,
			contradicted: 1,
			staleRate: 0.8,
			staleRateCounted: 4 / 6,
			medianDelayHours: 4.25,
			medianDelayEntries: 3.5,
			staleWithLaterCompaction: 3,
			shownAfterStale: 2,
			shownAfterStaleWithoutCorrection: 1,
			staleExposures: 3,
			staleExposuresWithoutCorrection: 1,
			shownInLastCompaction: 1,
			evidenceDropped: 1,
		});
	});

	it("leaves the rates and medians null when nothing was judged or no delay is known", () => {
		expect(summarise({ ...zero, everShown: 0, analyses: [] })).toMatchObject({
			stale: 0,
			staleRate: null,
			staleRateCounted: null,
			medianDelayHours: null,
			medianDelayEntries: null,
		});
		expect(summarise({ ...zero, noCandidates: 1, everShown: 0, analyses: [] })).toMatchObject({
			staleRate: null,
			staleRateCounted: 0,
		});
		const one = summarise({
			...zero,
			reflections: 1,
			judged: 1,
			everShown: 1,
			analyses: [analysis({ shownAfterStale: 1, shownAfterStaleWithoutCorrection: 1, compactionsAfterEvidence: 1 })],
		});
		expect(one).toMatchObject({ staleRate: 1, staleRateCounted: 1 });
	});

	it("writes the answer lines with exact figures, rounding half up to one decimal", () => {
		const all = summarise({ ...counts, everShown: 4, analyses });
		const md = renderReport([], all, meta);
		expect(md).toContain(
			"- 4 (80%) of judged reflections were later superseded or contradicted (3 superseded, 1 contradicted).",
		);
		expect(md).toContain("- Stale share of judged and no-candidate reflections: 4 (67%). This counts");
		expect(md).toContain("- Median delay from reflection to first stale evidence: 4.3 h (3.5 session entries).");
		expect(md).toContain(
			"- Of the 3 stale reflections with a later compaction, 2 (67%) were still rendered in a summary after the evidence, and 1 (33%) at least once without the correction.",
		);
		expect(md).toContain(
			"- Stale exposures (summary renders after the evidence): 3, of which 1 without the correction.",
		);
		expect(md).toContain("- Stale reflections whose evidence observation was later dropped by the dropper: 1 (25%).");
		expect(md).toContain("- Baseline: 4 (57%) of unique reflections reached at least one later summary.");
	});

	it("writes the per-session rows, with – for missing figures and 0 (0%) on an empty base", () => {
		const empty = summarise({ ...zero, everShown: 0, analyses: [] });
		const one = summarise({
			...zero,
			reflections: 1,
			judged: 1,
			everShown: 1,
			analyses: [analysis({ shownAfterStale: 1, shownAfterStaleWithoutCorrection: 1, compactionsAfterEvidence: 1 })],
		});
		const all = summarise({ ...counts, everShown: 4, analyses });
		const md = renderReport(
			[
				{ name: "x", totals: empty },
				{ name: "y", totals: one },
			],
			all,
			meta,
		);
		expect(md).toContain("| x | 0 | 0 | 0 | – | – | 0 (0%) | 0 (0%) | 0 | 0 |");
		expect(md).toContain("| y | 1 | 1 | 1 | 100.0% | 1 | 1 (100%) | 1 (100%) | 1 | 0 |");
		expect(md).toContain("| **All** | 8 | 5 | 4 | 80.0% | 4.3 | 2 (67%) | 1 (33%) | 3 | 1 |");
		expect(md).toContain("| **All** | 8 | 1 | 1 | 0 | 1 | 5 | 2 | 1 |");
	});
});

describe("renderSpotCheck sections", () => {
	it("lists consistent and refined pairs as not stale, and no other verdict", () => {
		const row = (verdict: string, candidateId: string) => ({
			verdict,
			session: "s",
			reflectionId: "r",
			candidateId,
			reflectionTime: "t1",
			candidateTime: "t2",
			reflection: "R",
			candidate: "C",
			candidateKind: "observation",
			reason: "why",
		});
		const md = renderSpotCheck([row("consistent", "c1"), row("refined", "c2"), row("unrelated", "c3")]);
		expect(md.match(/^### /gm)).toHaveLength(2);
		expect(md).toContain("consistent (s)");
		expect(md).toContain("refined (s)");
		expect(md).not.toContain("unrelated");
	});
});

describe("hash order of sampleStable", () => {
	it("orders rows by an FNV-1a hash of the seed and the key", () => {
		const keys = ["row7", "row2", "row9", "row0", "row4", "row1"];
		expect(sampleStable(keys, keys.length, (k) => k)).toEqual(["row4", "row7", "row0", "row1", "row2", "row9"]);
	});
});

describe("planSessions cap", () => {
	it("keeps file order when the candidates do not exceed the cap", () => {
		const ids = ["c", "b", "a"];
		const session = {
			name: "s",
			ledger: { reflections: ids.map((id) => ({ id })) },
			candidates: new Map(ids.map((id) => [id, []])),
		};
		const [only] = planSessions([session], 3);
		expect(only.toJudge.map((r) => r.id)).toEqual(["c", "b", "a"]);
	});
});

describe("session helpers and progress edges", () => {
	it("parses a one-character provider", () => {
		expect(parseModelSpec("p/m")).toEqual({ provider: "p", id: "m" });
	});

	it("orders file names both ways", () => {
		expect(byFileName("/s/2026-10-05.jsonl", "/s/2026-09-01.jsonl")).toBeGreaterThan(0);
		expect(byFileName("/s/2026-09-01.jsonl", "/s/2026-10-05.jsonl")).toBeLessThan(0);
	});

	it("takes the id after the underscore when the stem starts with one", () => {
		expect(sessionName("/h/x/--Users-me-Documents-Projects-p--/_0123abcd-ef.jsonl")).toBe("p _0123abcd- 0123abcd");
	});

	it("keeps a file with one reflection entry and drops one with none", () => {
		expect(
			rankSessions(
				[
					{ file: "a", n: 0 },
					{ file: "b", n: 1 },
				],
				5,
			),
		).toEqual(["b"]);
	});

	it("reports progress from the time the run started, not from the clock's zero", () => {
		const lines: string[] = [];
		let now = 60_000;
		const progress = createProgress(
			100,
			(line) => lines.push(line),
			() => now,
		);
		now = 120_000;
		for (let i = 0; i < 25; i++) progress.record(true);
		expect(lines).toEqual(["  25 judged, 75 left, 0 failed, ~3 min to go"]);
	});
});
