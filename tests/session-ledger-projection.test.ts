import { describe, expect, it } from "vitest";

import {
	buildCompactionProjection,
	diffProjection,
	fullProjection,
	latestFullFoldBoundaryId,
	visibleProjection,
} from "../src/session-ledger/index.js";
import {
	compactionEntry,
	memoryDetails,
	observation,
	observationsDroppedEntry,
	observationsRecordedEntry,
	oldV2CompactionDetails,
	reflection,
	reflectionsRecordedEntry,
	reflectionsSupersededEntry,
	textCustomMessage,
} from "./fixtures/session.js";

describe("session-ledger V3 projections", () => {
	it("full projection folds observations, reflections, and drops through the target", () => {
		const obs1 = observation("aaaaaaaaaaaa");
		const obs2 = observation("bbbbbbbbbbbb");
		const ref1 = reflection("eeeeeeeeeeee", ["aaaaaaaaaaaa"]);
		const entries = [
			textCustomMessage("raw-1", "aaaa"),
			observationsRecordedEntry("om-aaaaaaaaaaaa", { observations: [obs1, obs2], coversUpToId: "raw-1" }),
			reflectionsRecordedEntry("om-eeeeeeeeeeee", { reflections: [ref1], coversUpToId: "raw-1" }),
			observationsDroppedEntry("om-drop-1", { observationIds: ["aaaaaaaaaaaa"], coversUpToId: "om-eeeeeeeeeeee" }),
		];

		const projection = fullProjection(entries);

		expect(projection.observations.map((obs) => obs.id)).toEqual(["bbbbbbbbbbbb"]);
		expect(projection.reflections.map((ref) => ref.id)).toEqual(["eeeeeeeeeeee"]);
	});

	it("visible projection is empty when there is no V3 compaction", () => {
		const entries = [
			textCustomMessage("raw-1", "aaaa"),
			observationsRecordedEntry("om-aaaaaaaaaaaa", {
				observations: [observation("aaaaaaaaaaaa")],
				coversUpToId: "raw-1",
			}),
		];

		expect(visibleProjection(entries)).toEqual({ observations: [], reflections: [] });
	});

	it("visible projection uses the latest valid om.folded compaction details", () => {
		const obs1 = observation("aaaaaaaaaaaa");
		const ref1 = reflection("eeeeeeeeeeee", ["aaaaaaaaaaaa"]);
		const obs2 = observation("bbbbbbbbbbbb");
		const entries = [
			textCustomMessage("raw-1", "aaaa"),
			compactionEntry("cmp-1", {
				firstKeptEntryId: "raw-1",
				details: memoryDetails({ observations: [obs1], reflections: [] }),
			}),
			textCustomMessage("raw-2", "bbbb"),
			compactionEntry("cmp-2", {
				firstKeptEntryId: "raw-2",
				details: memoryDetails({ fullFold: true, observations: [obs2], reflections: [ref1] }),
			}),
		];

		expect(visibleProjection(entries)).toEqual({ observations: [obs2], reflections: [ref1] });
	});

	it("ignores old V2 compaction details for visible projection", () => {
		const entries = [
			textCustomMessage("raw-1", "aaaa"),
			compactionEntry("cmp-v2", { firstKeptEntryId: "raw-1", details: oldV2CompactionDetails() }),
		];

		expect(visibleProjection(entries)).toEqual({ observations: [], reflections: [] });
	});

	it("finds the latest full-fold boundary", () => {
		const entries = [
			textCustomMessage("raw-1", "aaaa"),
			compactionEntry("cmp-1", { firstKeptEntryId: "raw-1", details: memoryDetails({ fullFold: true }) }),
			textCustomMessage("raw-2", "bbbb"),
			compactionEntry("cmp-2", { firstKeptEntryId: "raw-2", details: memoryDetails({ fullFold: false }) }),
			textCustomMessage("raw-3", "cccc"),
			compactionEntry("cmp-3", { firstKeptEntryId: "raw-3", details: memoryDetails({ fullFold: true }) }),
		];

		expect(latestFullFoldBoundaryId(entries)).toBe("raw-3");
	});

	it("first compaction is a full fold applying observations, reflections, and drops through the boundary", () => {
		const obs1 = observation("aaaaaaaaaaaa", { sourceEntryIds: ["raw-2"], tokenCount: 10 });
		const ref1 = reflection("eeeeeeeeeeee", ["aaaaaaaaaaaa"]);
		const entries = [
			textCustomMessage("raw-1", "aaaa"),
			textCustomMessage("raw-2", "bbbb"),
			observationsRecordedEntry("om-aaaaaaaaaaaa", { observations: [obs1], coversUpToId: "raw-2" }),
			reflectionsRecordedEntry("om-eeeeeeeeeeee", { reflections: [ref1], coversUpToId: "raw-2" }),
			observationsDroppedEntry("om-drop-1", { observationIds: ["aaaaaaaaaaaa"], coversUpToId: "raw-2" }),
		];

		const result = buildCompactionProjection(entries, "raw-2", { observationsPoolMaxTokens: 100 });

		expect(result.fullFold).toBe(true);
		expect(result.observations).toEqual([]);
		expect(result.reflections.map((ref) => ref.id)).toEqual(["eeeeeeeeeeee"]);
		expect(result.details).toMatchObject({ type: "amnesia.folded", version: 1, fullFold: true });
	});

	it("compaction projection after a prior full fold applies new reflections and drops through the new boundary", () => {
		const obs1 = observation("aaaaaaaaaaaa", { tokenCount: 5 });
		const obs2 = observation("bbbbbbbbbbbb", { tokenCount: 5 });
		const ref1 = reflection("eeeeeeeeeeee", ["aaaaaaaaaaaa"]);
		const ref2 = reflection("ffffffffffff", ["bbbbbbbbbbbb"]);
		const entries = [
			textCustomMessage("raw-1", "aaaa"),
			observationsRecordedEntry("om-aaaaaaaaaaaa", { observations: [obs1], coversUpToId: "raw-1" }),
			reflectionsRecordedEntry("om-eeeeeeeeeeee", { reflections: [ref1], coversUpToId: "raw-1" }),
			compactionEntry("cmp-full", {
				firstKeptEntryId: "raw-1",
				details: memoryDetails({ fullFold: true, observations: [obs1], reflections: [ref1] }),
			}),
			textCustomMessage("raw-2", "bbbb"),
			observationsRecordedEntry("om-bbbbbbbbbbbb", { observations: [obs2], coversUpToId: "raw-2" }),
			reflectionsRecordedEntry("om-ffffffffffff", { reflections: [ref2], coversUpToId: "raw-2" }),
			observationsDroppedEntry("om-drop-2", { observationIds: ["aaaaaaaaaaaa"], coversUpToId: "raw-2" }),
		];

		const result = buildCompactionProjection(entries, "raw-2", { observationsPoolMaxTokens: 100 });

		expect(result.fullFold).toBe(true);
		expect(result.observations.map((obs) => obs.id)).toEqual(["bbbbbbbbbbbb"]);
		expect(result.reflections.map((ref) => ref.id)).toEqual(["eeeeeeeeeeee", "ffffffffffff"]);
		expect(result.details).toMatchObject({ type: "amnesia.folded", version: 1, fullFold: true });
	});

	it("full compaction projection applies reflections and drops through current boundary by coverage", () => {
		const obs1 = observation("aaaaaaaaaaaa", { tokenCount: 80 });
		const obs2 = observation("bbbbbbbbbbbb", { tokenCount: 30 });
		const ref1 = reflection("eeeeeeeeeeee", ["aaaaaaaaaaaa"]);
		const ref2 = reflection("ffffffffffff", ["bbbbbbbbbbbb"]);
		const entries = [
			textCustomMessage("raw-1", "aaaa"),
			observationsRecordedEntry("om-aaaaaaaaaaaa", { observations: [obs1], coversUpToId: "raw-1" }),
			reflectionsRecordedEntry("om-eeeeeeeeeeee", { reflections: [ref1], coversUpToId: "raw-1" }),
			compactionEntry("cmp-full", {
				firstKeptEntryId: "raw-1",
				details: memoryDetails({ fullFold: true, observations: [obs1], reflections: [ref1] }),
			}),
			textCustomMessage("raw-2", "bbbb"),
			observationsRecordedEntry("om-bbbbbbbbbbbb", { observations: [obs2], coversUpToId: "raw-2" }),
			reflectionsRecordedEntry("om-ffffffffffff", { reflections: [ref2], coversUpToId: "raw-2" }),
			observationsDroppedEntry("om-drop-2", { observationIds: ["aaaaaaaaaaaa"], coversUpToId: "raw-2" }),
		];

		const result = buildCompactionProjection(entries, "raw-2", { observationsPoolMaxTokens: 100 });

		expect(result.fullFold).toBe(true);
		expect(result.observations.map((obs) => obs.id)).toEqual(["bbbbbbbbbbbb"]);
		expect(result.reflections.map((ref) => ref.id)).toEqual(["eeeeeeeeeeee", "ffffffffffff"]);
		expect(result.details).toMatchObject({ type: "amnesia.folded", version: 1, fullFold: true });
	});

	it("ignores dangling coversUpToId markers during projection", () => {
		const obs1 = observation("aaaaaaaaaaaa", { tokenCount: 10 });
		const ref1 = reflection("eeeeeeeeeeee", ["aaaaaaaaaaaa"]);
		const entries = [
			textCustomMessage("raw-1", "aaaa"),
			observationsRecordedEntry("om-aaaaaaaaaaaa", { observations: [obs1], coversUpToId: "missing" }),
			reflectionsRecordedEntry("om-eeeeeeeeeeee", { reflections: [ref1], coversUpToId: "missing" }),
			observationsDroppedEntry("om-drop-1", { observationIds: ["aaaaaaaaaaaa"], coversUpToId: "missing" }),
		];

		expect(() => fullProjection(entries, "raw-1")).not.toThrow();
		expect(fullProjection(entries, "raw-1")).toEqual({ observations: [], reflections: [] });
	});

	it("keeps the first covered observation and reflection for duplicate ids", () => {
		const firstObs = observation("aaaaaaaaaaaa", { content: "first observation" });
		const secondObs = observation("aaaaaaaaaaaa", { content: "second observation" });
		const firstRef = reflection("eeeeeeeeeeee", ["aaaaaaaaaaaa"], { content: "first reflection" });
		const secondRef = reflection("eeeeeeeeeeee", ["aaaaaaaaaaaa"], { content: "second reflection" });
		const entries = [
			textCustomMessage("raw-1", "aaaa"),
			observationsRecordedEntry("om-obs-1", { observations: [firstObs], coversUpToId: "raw-1" }),
			observationsRecordedEntry("om-obs-2", { observations: [secondObs], coversUpToId: "raw-1" }),
			reflectionsRecordedEntry("om-ref-1", { reflections: [firstRef], coversUpToId: "raw-1" }),
			reflectionsRecordedEntry("om-ref-2", { reflections: [secondRef], coversUpToId: "raw-1" }),
		];

		const projection = fullProjection(entries, "raw-1");

		expect(projection.observations).toEqual([firstObs]);
		expect(projection.reflections).toEqual([firstRef]);
	});

	it("is a full fold regardless of observationsPoolMaxTokens", () => {
		const obs1 = observation("aaaaaaaaaaaa", { tokenCount: 50 });
		const entries = [
			textCustomMessage("raw-1", "aaaa"),
			observationsRecordedEntry("om-aaaaaaaaaaaa", { observations: [obs1], coversUpToId: "raw-1" }),
		];

		expect(buildCompactionProjection(entries, "raw-1", { observationsPoolMaxTokens: 1 }).fullFold).toBe(true);
		expect(buildCompactionProjection(entries, "raw-1", { observationsPoolMaxTokens: 50 }).fullFold).toBe(true);
		expect(buildCompactionProjection(entries, "raw-1", { observationsPoolMaxTokens: 10_000 }).fullFold).toBe(true);
	});

	it("reports visible/full drift", () => {
		const visible = { observations: [observation("aaaaaaaaaaaa")], reflections: [] };
		const full = {
			observations: [observation("aaaaaaaaaaaa"), observation("bbbbbbbbbbbb")],
			reflections: [reflection("eeeeeeeeeeee", ["bbbbbbbbbbbb"])],
		};

		const diff = diffProjection(visible, full);

		expect(diff.observationsOnlyInFull.map((obs) => obs.id)).toEqual(["bbbbbbbbbbbb"]);
		expect(diff.reflectionsOnlyInFull.map((ref) => ref.id)).toEqual(["eeeeeeeeeeee"]);
	});
});

describe("fold boundary persisted by a moved-cut full fold (PR #81 review, issue 1)", () => {
	// An assistant tool-call message (raw-2) with two results: raw-3 is observed,
	// raw-4 is not. The hook retained raw text from raw-2 (a valid cut point)
	// but folded memory, drops, and reflections through raw-3.
	const obsA = observation("aaaaaaaaaaaa", { sourceEntryIds: ["raw-3"], tokenCount: 50 });
	const obsB = observation("bbbbbbbbbbbb", { sourceEntryIds: ["raw-3"], tokenCount: 50 });
	const obsC = observation("cccccccccccc", { sourceEntryIds: ["raw-5"], tokenCount: 5 });
	const refR = reflection("eeeeeeeeeeee", ["aaaaaaaaaaaa"]);

	function branch(details: Record<string, unknown>) {
		return [
			textCustomMessage("raw-1", "aaaa"),
			textCustomMessage("raw-2", "bbbb"),
			textCustomMessage("raw-3", "cccc"),
			textCustomMessage("raw-4", "dddd"),
			observationsRecordedEntry("om-obs-1", { observations: [obsA, obsB], coversUpToId: "raw-3" }),
			reflectionsRecordedEntry("om-ref-1", { reflections: [refR], coversUpToId: "raw-3" }),
			observationsDroppedEntry("om-drop-1", { observationIds: ["aaaaaaaaaaaa"], coversUpToId: "raw-3" }),
			compactionEntry("cmp-1", { firstKeptEntryId: "raw-2", details }),
			textCustomMessage("raw-5", "eeee"),
			observationsRecordedEntry("om-obs-2", { observations: [obsC], coversUpToId: "raw-5" }),
		];
	}

	it("records the fold boundary in the compaction details", () => {
		const projection = buildCompactionProjection(branch({}).slice(0, 7), "raw-3", { observationsPoolMaxTokens: 1 });

		expect(projection.fullFold).toBe(true);
		expect(projection.details.foldThroughEntryId).toBe("raw-3");
	});

	it("uses the recorded fold boundary, not the retention boundary, for later maintenance", () => {
		const details = {
			...(memoryDetails({ fullFold: true, observations: [obsB], reflections: [refR] }) as object),
			foldThroughEntryId: "raw-3",
		};
		const entries = branch(details);

		expect(latestFullFoldBoundaryId(entries)).toBe("raw-3");
		const next = buildCompactionProjection(entries, "raw-5", { observationsPoolMaxTokens: 10_000 });

		expect(next.fullFold).toBe(true);
		expect(next.observations.map((obs) => obs.id)).toEqual(["bbbbbbbbbbbb", "cccccccccccc"]);
		expect(next.reflections.map((ref) => ref.id)).toEqual(["eeeeeeeeeeee"]);
	});

	it("full projection hides superseded reflections through the target", () => {
		const obs = observation("aaaaaaaaaaaa");
		const ref1 = reflection("eeeeeeeeeeee", ["aaaaaaaaaaaa"]);
		const ref2 = reflection("ffffffffffff", ["aaaaaaaaaaaa"]);
		const entries = [
			textCustomMessage("raw-1", "aaaa"),
			observationsRecordedEntry("om-obs", { observations: [obs], coversUpToId: "raw-1" }),
			reflectionsRecordedEntry("om-ref-1", { reflections: [ref1, ref2], coversUpToId: "raw-1" }),
			reflectionsSupersededEntry("om-sup-1", {
				supersessions: [{ supersededId: "eeeeeeeeeeee", replacedById: "ffffffffffff" }],
				coversUpToId: "om-ref-1",
			}),
		];

		const projection = fullProjection(entries);

		expect(projection.reflections.map((ref) => ref.id)).toEqual(["ffffffffffff"]);
	});

	it("full projection ignores supersessions whose coverage crosses the fold boundary", () => {
		const obs = observation("aaaaaaaaaaaa");
		const ref1 = reflection("eeeeeeeeeeee", ["aaaaaaaaaaaa"]);
		const ref2 = reflection("ffffffffffff", ["aaaaaaaaaaaa"]);
		const entries = [
			textCustomMessage("raw-1", "aaaa"),
			observationsRecordedEntry("om-obs", { observations: [obs], coversUpToId: "raw-1" }),
			reflectionsRecordedEntry("om-ref-1", { reflections: [ref1, ref2], coversUpToId: "raw-1" }),
			textCustomMessage("raw-2", "bbbb"),
			// Covers an entry after the fold boundary, so it must not apply.
			reflectionsSupersededEntry("om-sup-1", {
				supersessions: [{ supersededId: "eeeeeeeeeeee" }],
				coversUpToId: "raw-2",
			}),
		];

		const projection = fullProjection(entries, "om-ref-1");

		expect(projection.reflections.map((ref) => ref.id)).toEqual(["eeeeeeeeeeee", "ffffffffffff"]);
	});

	it("compaction projection hides superseded reflections in details and projections", () => {
		const obs = observation("aaaaaaaaaaaa");
		const ref1 = reflection("eeeeeeeeeeee", ["aaaaaaaaaaaa"]);
		const ref2 = reflection("ffffffffffff", ["aaaaaaaaaaaa"]);
		const entries = [
			textCustomMessage("raw-1", "aaaa"),
			observationsRecordedEntry("om-obs", { observations: [obs], coversUpToId: "raw-1" }),
			reflectionsRecordedEntry("om-ref-1", { reflections: [ref1, ref2], coversUpToId: "raw-1" }),
			reflectionsSupersededEntry("om-sup-1", {
				supersessions: [{ supersededId: "eeeeeeeeeeee", reason: "retracted" }],
				coversUpToId: "om-ref-1",
			}),
		];

		const result = buildCompactionProjection(entries, "om-sup-1", { observationsPoolMaxTokens: 100 });

		expect(result.reflections.map((ref) => ref.id)).toEqual(["ffffffffffff"]);
		expect(result.details.reflections.map((ref) => ref.id)).toEqual(["ffffffffffff"]);
	});

	it("revives a re-recorded reflection on A -> B -> A revert during projection", () => {
		const obs = observation("aaaaaaaaaaaa");
		const refA = reflection("eeeeeeeeeeee", ["aaaaaaaaaaaa"], { content: "Database is SQLite." });
		const refB = reflection("ffffffffffff", ["aaaaaaaaaaaa"], { content: "Database is Postgres." });
		const entries = [
			textCustomMessage("raw-1", "aaaa"),
			observationsRecordedEntry("obs-1", { observations: [obs], coversUpToId: "raw-1" }),
			reflectionsRecordedEntry("ref-1", { reflections: [refA], coversUpToId: "raw-1" }),
			reflectionsRecordedEntry("ref-2", { reflections: [refB], coversUpToId: "raw-1" }),
			reflectionsSupersededEntry("sup-1", {
				supersessions: [{ supersededId: "eeeeeeeeeeee", replacedById: "ffffffffffff" }],
				coversUpToId: "raw-1",
			}),
			reflectionsRecordedEntry("ref-3", { reflections: [refA], coversUpToId: "raw-1" }),
			reflectionsSupersededEntry("sup-2", {
				supersessions: [{ supersededId: "ffffffffffff", replacedById: "eeeeeeeeeeee" }],
				coversUpToId: "raw-1",
			}),
		];

		const projection = fullProjection(entries, "raw-1");

		expect(projection.reflections.map((ref) => ref.id)).toEqual(["eeeeeeeeeeee"]);
	});

	it("still falls back to firstKeptEntryId for older compactions without the field", () => {
		const entries = branch(
			memoryDetails({ fullFold: true, observations: [obsB], reflections: [refR] }) as Record<string, unknown>,
		);

		expect(latestFullFoldBoundaryId(entries)).toBe("raw-2");
	});
});
