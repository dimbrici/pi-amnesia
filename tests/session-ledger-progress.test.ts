import { describe, expect, it } from "vitest";

import {
	earlierCoverageMarkerId,
	entryIndexById,
	isSourceEntry,
	latestCoverageIndex,
	latestCoverageMarkerId,
	rawTokensAfterIndex,
	rawTokensSinceDropCoverage,
	rawTokensSinceLastCompaction,
	rawTokensSinceObservationCoverage,
	rawTokensSinceReflectionCoverage,
	realTokensSinceAnchor,
} from "../src/session-ledger/index.js";
import {
	branchSummary,
	compactionEntry,
	observation,
	observationsDroppedEntry,
	observationsRecordedEntry,
	oldV2ObservationEntry,
	rawMessage,
	reflection,
	reflectionsRecordedEntry,
	reflectionsSupersededEntry,
	textCustomMessage,
	V3_OBSERVATIONS_DROPPED,
	V3_OBSERVATIONS_RECORDED,
	V3_REFLECTIONS_RECORDED,
} from "./fixtures/session.js";

describe("session-ledger V3 progress helpers", () => {
	it("detects only raw/source entries as source entries", () => {
		expect(isSourceEntry(textCustomMessage("raw-1", "abcd"))).toBe(true);
		expect(isSourceEntry(branchSummary("sum-1", "abcd"))).toBe(true);
		expect(
			isSourceEntry(
				observationsRecordedEntry("om-1", {
					observations: [observation("aaaaaaaaaaaa")],
					coversUpToId: "raw-1",
				}),
			),
		).toBe(false);
		expect(isSourceEntry(compactionEntry("cmp-1"))).toBe(false);
	});

	it("builds a branch id to index map", () => {
		const entries = [textCustomMessage("raw-1", "abcd"), textCustomMessage("raw-2", "efgh")];
		expect(entryIndexById(entries).get("raw-1")).toBe(0);
		expect(entryIndexById(entries).get("raw-2")).toBe(1);
	});

	it("counts raw tokens after a branch index and ignores memory/compaction entries", () => {
		const entries = [
			textCustomMessage("raw-1", "aaaa"),
			observationsRecordedEntry("om-1", { observations: [observation("aaaaaaaaaaaa")], coversUpToId: "raw-1" }),
			textCustomMessage("raw-2", "bbbbbbbb"),
			compactionEntry("cmp-1", { firstKeptEntryId: "raw-2" }),
			branchSummary("sum-1", "cccccccccccc"),
		];

		expect(rawTokensAfterIndex(entries, 0)).toBe(5); // raw-2: 2 + sum-1: 3
		expect(rawTokensAfterIndex(entries, 1)).toBe(5);
		expect(rawTokensAfterIndex(entries, 2)).toBe(3);
	});

	it("uses independent coverage clocks for observations, reflections, and drops", () => {
		const entries = [
			textCustomMessage("raw-1", "aaaa"),
			observationsRecordedEntry("om-aaaaaaaaaaaa", {
				observations: [observation("aaaaaaaaaaaa")],
				coversUpToId: "raw-1",
			}),
			textCustomMessage("raw-2", "bbbbbbbb"),
			reflectionsRecordedEntry("om-eeeeeeeeeeee", {
				reflections: [reflection("eeeeeeeeeeee", ["aaaaaaaaaaaa"])],
				coversUpToId: "raw-2",
			}),
			textCustomMessage("raw-3", "cccccccccccc"),
			observationsDroppedEntry("om-drop-1", { observationIds: ["aaaaaaaaaaaa"], coversUpToId: "om-eeeeeeeeeeee" }),
			textCustomMessage("raw-4", "dddddddddddddddd"),
		];

		expect(rawTokensSinceObservationCoverage(entries)).toBe(9); // raw-2 + raw-3 + raw-4
		expect(rawTokensSinceReflectionCoverage(entries)).toBe(7); // raw-3 + raw-4
		expect(rawTokensSinceDropCoverage(entries)).toBe(7); // covers ledger entry om-eeeeeeeeeeee, raw after it
	});

	it("lets coversUpToId point to a memory ledger entry", () => {
		const entries = [
			textCustomMessage("raw-1", "aaaa"),
			reflectionsRecordedEntry("om-eeeeeeeeeeee", {
				reflections: [reflection("eeeeeeeeeeee", ["aaaaaaaaaaaa"])],
				coversUpToId: "raw-1",
			}),
			observationsDroppedEntry("om-drop-1", { observationIds: ["aaaaaaaaaaaa"], coversUpToId: "om-eeeeeeeeeeee" }),
			textCustomMessage("raw-2", "bbbbbbbb"),
		];

		expect(latestCoverageIndex(entries, V3_OBSERVATIONS_DROPPED)).toBe(1);
		expect(rawTokensSinceDropCoverage(entries)).toBe(2);
	});

	it("chooses the max covered branch position, not merely latest ledger entry order", () => {
		const entries = [
			textCustomMessage("raw-1", "aaaa"),
			textCustomMessage("raw-2", "bbbbbbbb"),
			observationsRecordedEntry("om-aaaaaaaaaaaa", {
				observations: [observation("aaaaaaaaaaaa")],
				coversUpToId: "raw-2",
			}),
			observationsRecordedEntry("om-bbbbbbbbbbbb", {
				observations: [observation("bbbbbbbbbbbb")],
				coversUpToId: "raw-1",
			}),
			textCustomMessage("raw-3", "cccccccccccc"),
		];

		expect(latestCoverageIndex(entries, V3_OBSERVATIONS_RECORDED)).toBe(1);
		expect(latestCoverageMarkerId(entries, V3_OBSERVATIONS_RECORDED)).toBe("raw-2");
		expect(rawTokensSinceObservationCoverage(entries)).toBe(3);
	});

	it("returns latest inner coverage marker and earlier marker by branch index", () => {
		const entries = [
			textCustomMessage("raw-1", "aaaa"),
			textCustomMessage("raw-2", "bbbbbbbb"),
			textCustomMessage("raw-3", "cccccccccccc"),
			observationsRecordedEntry("om-obs", { observations: [observation("aaaaaaaaaaaa")], coversUpToId: "raw-3" }),
			reflectionsRecordedEntry("om-ref", {
				reflections: [reflection("eeeeeeeeeeee", ["aaaaaaaaaaaa"])],
				coversUpToId: "raw-2",
			}),
		];

		expect(latestCoverageMarkerId(entries, V3_OBSERVATIONS_RECORDED)).toBe("raw-3");
		expect(latestCoverageMarkerId(entries, V3_REFLECTIONS_RECORDED)).toBe("raw-2");
		expect(earlierCoverageMarkerId(entries, "raw-3", "raw-2")).toBe("raw-2");
		expect(earlierCoverageMarkerId(entries, "raw-1", undefined)).toBe("raw-1");
		expect(earlierCoverageMarkerId(entries, "missing", "raw-2")).toBe("raw-2");
		expect(earlierCoverageMarkerId(entries, "missing-a", "missing-b")).toBeUndefined();
	});

	it("ignores invalid coverage markers and old V2 markers without throwing", () => {
		const entries = [
			textCustomMessage("raw-1", "aaaa"),
			oldV2ObservationEntry("v2-obs"),
			observationsRecordedEntry("om-obs-invalid", {
				observations: [observation("aaaaaaaaaaaa")],
				coversUpToId: "missing",
			}),
			textCustomMessage("raw-2", "bbbbbbbb"),
		];

		expect(() => rawTokensSinceObservationCoverage(entries)).not.toThrow();
		expect(rawTokensSinceObservationCoverage(entries)).toBe(3);
		expect(latestCoverageIndex(entries, V3_REFLECTIONS_RECORDED)).toBe(-1);
	});

	it("counts raw tokens since the latest Pi compaction without throwing on old memory details", () => {
		const entries = [
			textCustomMessage("raw-1", "aaaa"),
			compactionEntry("cmp-1", { firstKeptEntryId: "raw-1" }),
			oldV2ObservationEntry("v2-obs"),
			textCustomMessage("raw-2", "bbbbbbbb"),
		];

		expect(rawTokensSinceLastCompaction(entries)).toBe(3); // raw-1 + raw-2 from live tail starting at firstKeptEntryId
	});
});

describe("realTokensSinceAnchor", () => {
	const usageEntry = (id: string, usage: unknown, stopReason = "stop") => ({
		type: "message",
		id,
		parentId: null,
		timestamp: "2026-05-02T10:00:00.000Z",
		message: { role: "assistant", stopReason, usage, content: [{ type: "text", text: "ok" }] },
	});
	/** The coverage marker covers raw-1, so the baseline is the usage at or before raw-1. */
	const covered = [
		rawMessage("raw-1", "hi"),
		observationsRecordedEntry("om-obs", { observations: [observation("aaaaaaaaaaaa")], coversUpToId: "raw-1" }),
	];
	const cut = (id: string) => compactionEntry(id, { firstKeptEntryId: "raw-1" });

	it("measures from zero, and never reports negative growth, when nothing anchors the count", () => {
		expect(realTokensSinceAnchor(covered, undefined, 1_234)).toBe(1_234);
		expect(realTokensSinceAnchor(covered, undefined, -5)).toBe(0);
	});

	it("measures growth since the provider usage at observation coverage", () => {
		const entries = [usageEntry("a1", { totalTokens: 1_000 }), ...covered];

		expect(realTokensSinceAnchor(entries, V3_OBSERVATIONS_RECORDED, 1_800)).toBe(800);
	});

	it("sums input, output and cache usage when no total is reported", () => {
		const entries = [
			usageEntry("a1", { totalTokens: 0, input: 100, output: 20, cacheRead: 5, cacheWrite: 1 }),
			...covered,
		];

		expect(realTokensSinceAnchor(entries, V3_OBSERVATIONS_RECORDED, 300)).toBe(174);
	});

	it("cannot measure a baseline from usage that is missing, partial, zero, or from a failed turn", () => {
		const current = 2_000;
		expect(realTokensSinceAnchor(covered, V3_OBSERVATIONS_RECORDED, current)).toBeUndefined();
		expect(
			realTokensSinceAnchor([usageEntry("a1", { input: 100 }), ...covered], V3_OBSERVATIONS_RECORDED, current),
		).toBeUndefined();
		expect(
			realTokensSinceAnchor(
				[usageEntry("a1", { totalTokens: 0, input: 0 }), ...covered],
				V3_OBSERVATIONS_RECORDED,
				current,
			),
		).toBeUndefined();
		expect(
			realTokensSinceAnchor(
				[usageEntry("a1", { totalTokens: 1_000 }, "error"), ...covered],
				V3_OBSERVATIONS_RECORDED,
				current,
			),
		).toBeUndefined();
	});

	it("reports nothing when the context shrank below the baseline, a different accounting basis", () => {
		const entries = [usageEntry("a1", { totalTokens: 1_000 }), ...covered];

		expect(realTokensSinceAnchor(entries, V3_OBSERVATIONS_RECORDED, 900)).toBeUndefined();
	});

	it("measures from the first assistant usage after a compaction that is newer than coverage", () => {
		const entries = [
			usageEntry("a1", { totalTokens: 1_000 }),
			...covered,
			cut("cmp"),
			usageEntry("a2", { totalTokens: 600 }),
		];

		expect(realTokensSinceAnchor(entries, V3_OBSERVATIONS_RECORDED, 900)).toBe(300);
		expect(realTokensSinceAnchor([...covered, cut("cmp")], V3_OBSERVATIONS_RECORDED, 900)).toBeUndefined();
		expect(realTokensSinceAnchor(entries, V3_OBSERVATIONS_RECORDED, 500)).toBeUndefined();
	});

	it("ignores usage from before a compaction when measuring from an older coverage marker", () => {
		const entries = [cut("cmp"), usageEntry("a1", { totalTokens: 500 }), ...covered];

		expect(realTokensSinceAnchor(entries, V3_OBSERVATIONS_RECORDED, 700)).toBe(200);
		expect(
			realTokensSinceAnchor(
				[usageEntry("a0", { totalTokens: 9_000 }), cut("cmp"), ...covered],
				V3_OBSERVATIONS_RECORDED,
				700,
			),
		).toBeUndefined();
	});

	it("anchors reflection provider deltas on retraction-only amnesia.reflections.superseded entries", () => {
		const entries = [
			usageEntry("a1", { totalTokens: 1_000 }),
			rawMessage("u1", "first"),
			reflectionsSupersededEntry("sup-1", {
				supersessions: [{ supersededId: "eeeeeeeeeeee" }],
				coversUpToId: "u1",
			}),
			usageEntry("a2", { totalTokens: 2_500 }),
		];

		expect(realTokensSinceAnchor(entries, V3_REFLECTIONS_RECORDED, 2_800)).toBe(1_800);
	});
});
