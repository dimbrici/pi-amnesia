import { describe, expect, it } from "vitest";

import { foldLedger } from "../src/session-ledger/index.js";
import {
	branchSummary,
	observation,
	observationsDroppedEntry,
	observationsRecordedEntry,
	oldV2ObservationEntry,
	reflection,
	reflectionsRecordedEntry,
	reflectionsSupersededEntry,
	textCustomMessage,
} from "./fixtures/session.js";

describe("session-ledger V3 folding", () => {
	it("folds observations and reflections from branch root through the target entry", () => {
		const obs1 = observation("aaaaaaaaaaaa", { sourceEntryIds: ["raw-1"] });
		const obs2 = observation("bbbbbbbbbbbb", { sourceEntryIds: ["raw-2"] });
		const ref1 = reflection("eeeeeeeeeeee", ["aaaaaaaaaaaa"]);
		const entries = [
			textCustomMessage("raw-1", "aaaa"),
			observationsRecordedEntry("om-aaaaaaaaaaaa", { observations: [obs1], coversUpToId: "raw-1" }),
			textCustomMessage("raw-2", "bbbb"),
			reflectionsRecordedEntry("om-eeeeeeeeeeee", { reflections: [ref1], coversUpToId: "raw-2" }),
			observationsRecordedEntry("om-bbbbbbbbbbbb", { observations: [obs2], coversUpToId: "raw-2" }),
		];

		const folded = foldLedger(entries, { upToEntryId: "om-eeeeeeeeeeee" });

		expect(folded.observations.map((obs) => obs.id)).toEqual(["aaaaaaaaaaaa"]);
		expect(folded.activeObservations.map((obs) => obs.id)).toEqual(["aaaaaaaaaaaa"]);
		expect(folded.reflections.map((ref) => ref.id)).toEqual(["eeeeeeeeeeee"]);
		expect(folded.observationsById.get("bbbbbbbbbbbb")).toBeUndefined();
	});

	it("applies drops as tombstones while preserving observation history", () => {
		const obs1 = observation("aaaaaaaaaaaa");
		const obs2 = observation("bbbbbbbbbbbb");
		const entries = [
			textCustomMessage("raw-1", "aaaa"),
			observationsRecordedEntry("om-aaaaaaaaaaaa", { observations: [obs1, obs2], coversUpToId: "raw-1" }),
			observationsDroppedEntry("om-drop-1", { observationIds: ["aaaaaaaaaaaa"], coversUpToId: "raw-1" }),
		];

		const folded = foldLedger(entries);

		expect(folded.observations.map((obs) => obs.id)).toEqual(["aaaaaaaaaaaa", "bbbbbbbbbbbb"]);
		expect(folded.activeObservations.map((obs) => obs.id)).toEqual(["bbbbbbbbbbbb"]);
		expect(folded.droppedObservationIds.has("aaaaaaaaaaaa")).toBe(true);
		expect(folded.observationsById.get("aaaaaaaaaaaa")).toEqual(obs1);
	});

	it("keeps first valid observation and reflection when duplicate ids appear", () => {
		const firstObs = observation("aaaaaaaaaaaa", { content: "first observation" });
		const duplicateObs = observation("aaaaaaaaaaaa", { content: "duplicate observation" });
		const firstRef = reflection("eeeeeeeeeeee", ["aaaaaaaaaaaa"], { content: "first reflection" });
		const duplicateRef = reflection("eeeeeeeeeeee", ["aaaaaaaaaaaa"], { content: "duplicate reflection" });
		const entries = [
			textCustomMessage("raw-1", "aaaa"),
			observationsRecordedEntry("om-aaaaaaaaaaaa", { observations: [firstObs], coversUpToId: "raw-1" }),
			observationsRecordedEntry("om-bbbbbbbbbbbb", { observations: [duplicateObs], coversUpToId: "raw-1" }),
			reflectionsRecordedEntry("om-eeeeeeeeeeee", { reflections: [firstRef], coversUpToId: "raw-1" }),
			reflectionsRecordedEntry("om-ffffffffffff", { reflections: [duplicateRef], coversUpToId: "raw-1" }),
		];

		const folded = foldLedger(entries);

		expect(folded.observationsById.get("aaaaaaaaaaaa")?.content).toBe("first observation");
		expect(folded.reflectionsById.get("eeeeeeeeeeee")?.content).toBe("first reflection");
		expect(folded.observations).toHaveLength(1);
		expect(folded.reflections).toHaveLength(1);
	});

	it("retains tombstones for unknown drop ids without throwing", () => {
		const entries = [
			textCustomMessage("raw-1", "aaaa"),
			observationsDroppedEntry("om-drop-1", { observationIds: ["deadbeef0000"], coversUpToId: "raw-1" }),
		];

		const folded = foldLedger(entries);

		expect(folded.droppedObservationIds.has("deadbeef0000")).toBe(true);
		expect(folded.activeObservations).toEqual([]);
	});

	it("ignores old V2 entries and unknown custom entries", () => {
		const entries = [
			textCustomMessage("raw-1", "aaaa"),
			oldV2ObservationEntry("v2-obs"),
			{
				type: "custom",
				id: "unknown",
				parentId: null,
				timestamp: "2026-05-02T10:00:00.000Z",
				customType: "other.memory",
				data: { any: true },
			},
		];

		const folded = foldLedger(entries);

		expect(folded.observations).toEqual([]);
		expect(folded.reflections).toEqual([]);
		expect(folded.activeObservations).toEqual([]);
	});

	it("folds only the branch path supplied by the caller", () => {
		const mainObs = observation("aaaa00000000", { sourceEntryIds: ["raw-main"] });
		const forkObs = observation("bbbb00000000", { sourceEntryIds: ["raw-fork"] });
		const mainBranch = [
			branchSummary("root", "root summary"),
			textCustomMessage("raw-main", "main"),
			observationsRecordedEntry("main-ledger", { observations: [mainObs], coversUpToId: "raw-main" }),
		];
		const forkBranch = [
			branchSummary("root", "root summary"),
			textCustomMessage("raw-fork", "fork"),
			observationsRecordedEntry("fork-ledger", { observations: [forkObs], coversUpToId: "raw-fork" }),
		];

		expect(foldLedger(mainBranch).observations.map((obs) => obs.id)).toEqual(["aaaa00000000"]);
		expect(foldLedger(forkBranch).observations.map((obs) => obs.id)).toEqual(["bbbb00000000"]);
	});

	it("excludes superseded reflections from activeReflections while keeping full history", () => {
		const ref1 = reflection("aaaaaaaaaaaa", ["bbbbbbbbbbbb"]);
		const ref2 = reflection("cccccccccccc", ["bbbbbbbbbbbb"]);
		const entries = [
			textCustomMessage("raw-1", "aaaa"),
			observationsRecordedEntry("om-obs", {
				observations: [observation("bbbbbbbbbbbb", { sourceEntryIds: ["raw-1"] })],
				coversUpToId: "raw-1",
			}),
			reflectionsRecordedEntry("om-ref-1", { reflections: [ref1, ref2], coversUpToId: "raw-1" }),
			reflectionsSupersededEntry("om-sup-1", {
				supersessions: [{ supersededId: "aaaaaaaaaaaa", replacedById: "cccccccccccc" }],
				coversUpToId: "om-ref-1",
			}),
		];

		const folded = foldLedger(entries);

		expect(folded.reflections.map((ref) => ref.id)).toEqual(["aaaaaaaaaaaa", "cccccccccccc"]);
		expect(folded.activeReflections.map((ref) => ref.id)).toEqual(["cccccccccccc"]);
		expect(folded.supersededReflectionIds.has("aaaaaaaaaaaa")).toBe(true);
	});

	it("records replacement and retraction supersessions with first-valid-wins semantics", () => {
		const ref1 = reflection("aaaaaaaaaaaa", ["bbbbbbbbbbbb"]);
		const ref2 = reflection("cccccccccccc", ["bbbbbbbbbbbb"]);
		const entries = [
			textCustomMessage("raw-1", "aaaa"),
			observationsRecordedEntry("om-obs", {
				observations: [observation("bbbbbbbbbbbb", { sourceEntryIds: ["raw-1"] })],
				coversUpToId: "raw-1",
			}),
			reflectionsRecordedEntry("om-ref-1", { reflections: [ref1, ref2], coversUpToId: "raw-1" }),
			reflectionsSupersededEntry("om-sup-1", {
				supersessions: [{ supersededId: "aaaaaaaaaaaa", reason: "first reason" }],
				coversUpToId: "om-ref-1",
			}),
			reflectionsSupersededEntry("om-sup-2", {
				supersessions: [
					{ supersededId: "aaaaaaaaaaaa", replacedById: "cccccccccccc", reason: "second reason" },
					{ supersededId: "cccccccccccc" },
				],
				coversUpToId: "om-sup-1",
			}),
		];

		const folded = foldLedger(entries);

		expect(folded.supersessionsById.get("aaaaaaaaaaaa")).toEqual({
			supersededId: "aaaaaaaaaaaa",
			reason: "first reason",
		});
		expect(folded.supersessionsById.get("cccccccccccc")).toEqual({ supersededId: "cccccccccccc" });
		expect(Array.from(folded.supersededReflectionIds)).toEqual(["aaaaaaaaaaaa", "cccccccccccc"]);
		expect(folded.activeReflections).toEqual([]);
	});

	it("ignores invalid superseded entries without affecting active reflections", () => {
		const ref1 = reflection("aaaaaaaaaaaa", ["bbbbbbbbbbbb"]);
		const entries = [
			textCustomMessage("raw-1", "aaaa"),
			observationsRecordedEntry("om-obs", {
				observations: [observation("bbbbbbbbbbbb", { sourceEntryIds: ["raw-1"] })],
				coversUpToId: "raw-1",
			}),
			reflectionsRecordedEntry("om-ref-1", { reflections: [ref1], coversUpToId: "raw-1" }),
			reflectionsSupersededEntry("om-sup-bad", { supersessions: [], coversUpToId: "raw-1" }),
		];

		const folded = foldLedger(entries);

		expect(folded.activeReflections.map((ref) => ref.id)).toEqual(["aaaaaaaaaaaa"]);
		expect(folded.supersededReflectionIds.size).toBe(0);
		expect(folded.supersessionsById.size).toBe(0);
	});

	it("revives a previously superseded reflection on A -> B -> A revert without losing both facts", () => {
		const obs = observation("bbbbbbbbbbbb", { sourceEntryIds: ["raw-1"] });
		const refA = reflection("aaaaaaaaaaaa", ["bbbbbbbbbbbb"], { content: "Database is SQLite." });
		const refB = reflection("cccccccccccc", ["bbbbbbbbbbbb"], { content: "Database is Postgres." });
		const refARevived = reflection("aaaaaaaaaaaa", ["bbbbbbbbbbbb"], {
			content: "Database is SQLite.",
			timestamp: "2026-05-03 12:00",
		});
		const entries = [
			textCustomMessage("raw-1", "a"),
			observationsRecordedEntry("obs-1", { observations: [obs], coversUpToId: "raw-1" }),
			reflectionsRecordedEntry("ref-1", { reflections: [refA], coversUpToId: "raw-1" }),
			reflectionsRecordedEntry("ref-2", { reflections: [refB], coversUpToId: "raw-1" }),
			reflectionsSupersededEntry("sup-1", {
				supersessions: [{ supersededId: "aaaaaaaaaaaa", replacedById: "cccccccccccc" }],
				coversUpToId: "raw-1",
			}),
			reflectionsRecordedEntry("ref-3", { reflections: [refARevived], coversUpToId: "raw-1" }),
			reflectionsSupersededEntry("sup-2", {
				supersessions: [{ supersededId: "cccccccccccc", replacedById: "aaaaaaaaaaaa" }],
				coversUpToId: "raw-1",
			}),
		];

		const folded = foldLedger(entries);

		expect(folded.activeReflections).toEqual([refARevived]);
		expect(folded.supersededReflectionIds.has("aaaaaaaaaaaa")).toBe(false);
		expect(folded.supersededReflectionIds.has("cccccccccccc")).toBe(true);
		expect(folded.supersessionsById.get("cccccccccccc")).toEqual({
			supersededId: "cccccccccccc",
			replacedById: "aaaaaaaaaaaa",
		});
	});
});
