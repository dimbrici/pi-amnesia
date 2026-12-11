import { describe, expect, it } from "vitest";
import { type Entry, type Observation, type Reflection, recallMemorySources } from "../src/session-ledger/recall.js";
import {
	AMNESIA_OBSERVATIONS_DROPPED,
	AMNESIA_OBSERVATIONS_RECORDED,
	AMNESIA_REFLECTIONS_RECORDED,
	AMNESIA_REFLECTIONS_SUPERSEDED,
} from "../src/session-ledger/types.js";

const OBS_1 = "aaaaaaaaaaaa";
const OBS_2 = "bbbbbbbbbbbb";
const REF_1 = "cccccccccccc";
const SAME_ID = "dddddddddddd";
const MISSING_OBS = "eeeeeeeeeeee";

function sourceEntry(id: string, content = `source ${id}`): Entry {
	return {
		type: "custom_message",
		id,
		timestamp: "2026-05-19T00:00:00.000Z",
		content,
	};
}

function nonSourceEntry(id: string): Entry {
	return {
		type: "custom",
		id,
		customType: "not-source",
		data: {},
	};
}

function observation(overrides: Partial<Observation> & Pick<Observation, "id" | "sourceEntryIds">): Observation {
	return {
		content: `Observation ${overrides.id}`,
		timestamp: "2026-05-19 00:00",
		relevance: "high",
		tokenCount: 4,
		...overrides,
	};
}

function reflection(overrides: Partial<Reflection> & Pick<Reflection, "id" | "supportingObservationIds">): Reflection {
	return {
		content: `Reflection ${overrides.id}`,
		tokenCount: 5,
		...overrides,
	};
}

function observationsEntry(id: string, observations: Observation[], coversUpToId = "src-1"): Entry {
	return {
		type: "custom",
		id,
		customType: AMNESIA_OBSERVATIONS_RECORDED,
		data: { observations, coversUpToId },
	};
}

function reflectionsEntry(id: string, reflections: Reflection[], coversUpToId = "src-1"): Entry {
	return {
		type: "custom",
		id,
		customType: AMNESIA_REFLECTIONS_RECORDED,
		data: { reflections, coversUpToId },
	};
}

function supersededEntry(
	id: string,
	supersessions: Array<{ supersededId: string; replacedById?: string; reason?: string }>,
	coversUpToId = "src-1",
): Entry {
	return {
		type: "custom",
		id,
		customType: AMNESIA_REFLECTIONS_SUPERSEDED,
		data: { supersessions, coversUpToId },
	};
}

function dropsEntry(id: string, observationIds: string[], coversUpToId = "src-1"): Entry {
	return {
		type: "custom",
		id,
		customType: AMNESIA_OBSERVATIONS_DROPPED,
		data: { observationIds, coversUpToId },
	};
}

describe("session-ledger recall", () => {
	it("recalls an active observation with source entries", () => {
		const entries = [
			sourceEntry("src-1", "important source"),
			observationsEntry("obs-entry-1", [observation({ id: OBS_1, sourceEntryIds: ["src-1"] })]),
		];

		const result = recallMemorySources(entries, OBS_1);

		expect(result.status).toBe("found");
		if (result.status !== "found") return;
		expect(result.kind).toBe("observation");
		expect(result.observations).toHaveLength(1);
		expect(result.observations[0].observation.id).toBe(OBS_1);
		expect(result.observations[0].status).toBe("active");
		expect(result.observations[0].sourceEntries.map((entry) => entry.id)).toEqual(["src-1"]);
		expect(result.partial).toBe(false);
	});

	it("recalls a dropped observation and preserves source evidence", () => {
		const entries = [
			sourceEntry("src-1"),
			observationsEntry("obs-entry-1", [observation({ id: OBS_1, sourceEntryIds: ["src-1"] })]),
			dropsEntry("drop-entry-1", [OBS_1]),
		];

		const result = recallMemorySources(entries, OBS_1);

		expect(result.status).toBe("found");
		if (result.status !== "found") return;
		expect(result.observations).toHaveLength(1);
		expect(result.observations[0].status).toBe("dropped");
		expect(result.observations[0].sourceEntries.map((entry) => entry.id)).toEqual(["src-1"]);
	});

	it("recalls a reflection with supporting observations", () => {
		const entries = [
			sourceEntry("src-1"),
			sourceEntry("src-2"),
			observationsEntry("obs-entry-1", [
				observation({ id: OBS_1, sourceEntryIds: ["src-1"] }),
				observation({ id: OBS_2, sourceEntryIds: ["src-2"] }),
			]),
			reflectionsEntry("ref-entry-1", [reflection({ id: REF_1, supportingObservationIds: [OBS_1, OBS_2] })]),
		];

		const result = recallMemorySources(entries, REF_1);

		expect(result.status).toBe("found");
		if (result.status !== "found") return;
		expect(result.kind).toBe("reflection");
		expect(result.reflections.map((match) => match.reflection.id)).toEqual([REF_1]);
		expect(result.reflections[0].status).toBe("active");
		expect(result.observations.map((match) => match.observation.id)).toEqual([OBS_1, OBS_2]);
		expect(result.sourceEntries.map((entry) => entry.id)).toEqual(["src-1", "src-2"]);
		expect(result.partial).toBe(false);
	});

	it("reports a superseded reflection as replaced while keeping its evidence", () => {
		const REPLACER = "ffffffffffff";
		const entries = [
			sourceEntry("src-1"),
			sourceEntry("src-2"),
			observationsEntry("obs-entry-1", [
				observation({ id: OBS_1, sourceEntryIds: ["src-1"] }),
				observation({ id: OBS_2, sourceEntryIds: ["src-2"] }),
			]),
			reflectionsEntry("ref-entry-1", [
				reflection({ id: REF_1, supportingObservationIds: [OBS_1, OBS_2] }),
				reflection({ id: REPLACER, supportingObservationIds: [OBS_1] }),
			]),
			supersededEntry("sup-entry-1", [{ supersededId: REF_1, replacedById: REPLACER, reason: "narrowed" }]),
		];

		const result = recallMemorySources(entries, REF_1);

		expect(result.status).toBe("found");
		if (result.status !== "found") return;
		expect(result.reflections).toHaveLength(1);
		expect(result.reflections[0].status).toBe("superseded");
		expect(result.reflections[0].replacedById).toBe(REPLACER);
		expect(result.reflections[0].supersessionReason).toBe("narrowed");
		expect(result.observations.map((match) => match.observation.id)).toEqual([OBS_1, OBS_2]);
		expect(result.sourceEntries.map((entry) => entry.id)).toEqual(["src-1", "src-2"]);
	});

	it("reports a retracted reflection without replacedById and an active reflection untouched", () => {
		const entries = [
			sourceEntry("src-1"),
			observationsEntry("obs-entry-1", [observation({ id: OBS_1, sourceEntryIds: ["src-1"] })]),
			reflectionsEntry("ref-entry-1", [reflection({ id: REF_1, supportingObservationIds: [OBS_1] })]),
			supersededEntry("sup-entry-1", [{ supersededId: REF_1, reason: "withdrawn" }]),
		];

		const superseded = recallMemorySources(entries, REF_1);
		expect(superseded.status === "found" && superseded.reflections[0].status).toBe("superseded");
		expect(superseded.status === "found" && superseded.reflections[0].replacedById).toBeUndefined();
		expect(superseded.status === "found" && superseded.reflections[0].supersessionReason).toBe("withdrawn");

		const other = recallMemorySources(entries, "123456789abc");
		expect(other.status).toBe("not_found");
	});

	it("marks supporting observations as dropped when recalling a reflection", () => {
		const entries = [
			sourceEntry("src-1"),
			observationsEntry("obs-entry-1", [observation({ id: OBS_1, sourceEntryIds: ["src-1"] })]),
			reflectionsEntry("ref-entry-1", [reflection({ id: REF_1, supportingObservationIds: [OBS_1] })]),
			dropsEntry("drop-entry-1", [OBS_1]),
		];

		const result = recallMemorySources(entries, REF_1);

		expect(result.status).toBe("found");
		if (result.status !== "found") return;
		expect(result.observations).toHaveLength(1);
		expect(result.observations[0].status).toBe("dropped");
	});

	it("reports missing and non-source source ids as partial recall", () => {
		const entries = [
			nonSourceEntry("custom-1"),
			observationsEntry("obs-entry-1", [observation({ id: OBS_1, sourceEntryIds: ["missing-src", "custom-1"] })]),
		];

		const result = recallMemorySources(entries, OBS_1);

		expect(result.status).toBe("found");
		if (result.status !== "found") return;
		expect(result.partial).toBe(true);
		expect(result.missingSourceEntryIds).toEqual(["missing-src"]);
		expect(result.nonSourceEntryIds).toEqual(["custom-1"]);
		expect(result.observations[0].sourceEntries).toEqual([]);
	});

	it("reports missing supporting observations as partial reflection recall", () => {
		const entries = [
			reflectionsEntry("ref-entry-1", [reflection({ id: REF_1, supportingObservationIds: [MISSING_OBS] })]),
		];

		const result = recallMemorySources(entries, REF_1);

		expect(result.status).toBe("found");
		if (result.status !== "found") return;
		expect(result.partial).toBe(true);
		expect(result.missingSupportingObservationIds).toEqual([MISSING_OBS]);
		expect(result.observations).toEqual([]);
	});

	it("returns not_found for unknown ids", () => {
		const entries = [
			sourceEntry("src-1"),
			observationsEntry("obs-entry-1", [observation({ id: OBS_1, sourceEntryIds: ["src-1"] })]),
		];

		const result = recallMemorySources(entries, "ffffffffffff");

		expect(result).toMatchObject({
			status: "not_found",
			memoryId: "ffffffffffff",
			collision: false,
			partial: false,
		});
	});

	it("ignores old V2 memory entries and details", () => {
		const entries: Entry[] = [
			{
				type: "custom",
				id: "old-obs-entry",
				customType: "om.observation",
				data: {
					records: [observation({ id: OBS_1, sourceEntryIds: ["src-1"] })],
					coversFromId: "src-1",
					coversUpToId: "src-1",
					tokenCount: 10,
				},
			},
			{
				type: "compaction",
				id: "old-compaction",
				firstKeptEntryId: "src-1",
				details: {
					type: "observational-memory",
					version: 4,
					observations: [observation({ id: OBS_2, sourceEntryIds: ["src-1"] })],
					reflections: [reflection({ id: REF_1, supportingObservationIds: [OBS_2] })],
				},
			},
		];

		expect(recallMemorySources(entries, OBS_1).status).toBe("not_found");
		expect(recallMemorySources(entries, OBS_2).status).toBe("not_found");
		expect(recallMemorySources(entries, REF_1).status).toBe("not_found");
	});

	it("reports collisions when an id matches multiple V3 records", () => {
		const entries = [
			sourceEntry("src-1"),
			observationsEntry("obs-entry-1", [observation({ id: SAME_ID, sourceEntryIds: ["src-1"] })]),
			reflectionsEntry("ref-entry-1", [reflection({ id: SAME_ID, supportingObservationIds: [SAME_ID] })]),
		];

		const result = recallMemorySources(entries, SAME_ID);

		expect(result.status).toBe("found");
		if (result.status !== "found") return;
		expect(result.kind).toBe("mixed");
		expect(result.collision).toBe(true);
		expect(result.observations).toHaveLength(1);
		expect(result.reflections).toHaveLength(1);
	});

	it("marks a revived reflection active again on A -> B -> A revert with no cycle", () => {
		const refB = "111111111111";
		const entries = [
			sourceEntry("src-1"),
			observationsEntry("obs-1", [observation({ id: OBS_1, sourceEntryIds: ["src-1"] })]),
			reflectionsEntry("ref-1", [reflection({ id: REF_1, supportingObservationIds: [OBS_1] })]),
			reflectionsEntry("ref-2", [reflection({ id: refB, supportingObservationIds: [OBS_1] })]),
			{
				type: "custom",
				id: "sup-1",
				customType: AMNESIA_REFLECTIONS_SUPERSEDED,
				data: { supersessions: [{ supersededId: REF_1, replacedById: refB }], coversUpToId: "src-1" },
			},
			reflectionsEntry("ref-3", [reflection({ id: REF_1, supportingObservationIds: [OBS_1] })]),
			{
				type: "custom",
				id: "sup-2",
				customType: AMNESIA_REFLECTIONS_SUPERSEDED,
				data: { supersessions: [{ supersededId: refB, replacedById: REF_1 }], coversUpToId: "src-1" },
			},
		];

		const recalledA = recallMemorySources(entries, REF_1);
		const recalledB = recallMemorySources(entries, refB);
		expect(recalledA.status).toBe("found");
		expect(recalledB.status).toBe("found");
		if (recalledA.status !== "found" || recalledB.status !== "found") return;
		expect(recalledA.reflections[0].status).toBe("active");
		expect(recalledB.reflections[0].status).toBe("superseded");
		expect(recalledB.reflections[0].replacedById).toBe(REF_1);
	});
});
