import { describe, expect, it } from "vitest";

import {
	AMNESIA_FOLDED,
	AMNESIA_OBSERVATIONS_DROPPED,
	AMNESIA_OBSERVATIONS_RECORDED,
	AMNESIA_REFLECTIONS_RECORDED,
	AMNESIA_REFLECTIONS_SUPERSEDED,
	buildObservationsDroppedData,
	buildObservationsRecordedData,
	buildReflectionsRecordedData,
	buildReflectionsSupersededData,
	deriveReflectionTimestamp,
	isMemoryDetails,
	isObservation,
	isObservationsDroppedData,
	isObservationsDroppedEntry,
	isObservationsRecordedData,
	isObservationsRecordedEntry,
	isObservationTag,
	isReflection,
	isReflectionSupersession,
	isReflectionsRecordedData,
	isReflectionsRecordedEntry,
	isReflectionsSupersededData,
	isReflectionsSupersededEntry,
	OBSERVATION_TAGS,
} from "../src/session-ledger/index.js";
import {
	memoryDetails,
	observation,
	observationsDroppedEntry,
	observationsRecordedEntry,
	oldV2CompactionDetails,
	oldV2ObservationEntry,
	reflection,
	reflectionsRecordedEntry,
} from "./fixtures/session.js";

describe("session-ledger V3 type guards and builders", () => {
	it("exports the V3 custom type constants", () => {
		expect(AMNESIA_OBSERVATIONS_RECORDED).toBe("amnesia.observations.recorded");
		expect(AMNESIA_REFLECTIONS_RECORDED).toBe("amnesia.reflections.recorded");
		expect(AMNESIA_OBSERVATIONS_DROPPED).toBe("amnesia.observations.dropped");
		expect(AMNESIA_FOLDED).toBe("amnesia.folded");
	});

	it("accepts valid V3 observation records and rejects observations without source ids", () => {
		expect(isObservation(observation("aaaaaaaaaaaa"))).toBe(true);
		expect(isObservation({ ...observation("bbbbbbbbbbbb"), sourceEntryIds: [] })).toBe(false);
		expect(isObservation({ ...observation("cccccccccccc"), sourceEntryIds: undefined })).toBe(false);
		expect(isObservation({ ...observation("dddddddddddd"), tokenCount: undefined })).toBe(false);
	});

	it("accepts valid V3 reflection records", () => {
		expect(isReflection(reflection("eeeeeeeeeeee", ["aaaaaaaaaaaa"]))).toBe(true);
		expect(isReflection({ ...reflection("ffffffffffff"), supportingObservationIds: undefined })).toBe(false);
		expect(isReflection({ ...reflection("111111111111"), tokenCount: undefined })).toBe(false);
	});

	it("exports the observation tag vocabulary and validates tags", () => {
		expect(OBSERVATION_TAGS).toEqual(["correction"]);
		expect(isObservationTag("correction")).toBe(true);
		expect(isObservationTag("note")).toBe(false);
		expect(isObservationTag(undefined)).toBe(false);
	});

	it("accepts observations with valid tags and rejects invalid ones", () => {
		expect(isObservation({ ...observation("aaaaaaaaaaaa"), tags: ["correction"] })).toBe(true);
		expect(isObservation({ ...observation("bbbbbbbbbbbb"), tags: [] })).toBe(true);
		expect(isObservation({ ...observation("cccccccccccc"), tags: ["correction", "note"] })).toBe(false);
		expect(isObservation({ ...observation("dddddddddddd"), tags: "correction" })).toBe(false);
		expect(isObservation({ ...observation("eeeeeeeeeeee"), tags: undefined })).toBe(true);
	});

	it("accepts reflections with a non-empty timestamp and rejects empty ones", () => {
		expect(isReflection({ ...reflection("aaaaaaaaaaaa"), timestamp: "2026-05-02 10:30" })).toBe(true);
		expect(isReflection({ ...reflection("bbbbbbbbbbbb"), timestamp: undefined })).toBe(true);
		expect(isReflection({ ...reflection("cccccccccccc"), timestamp: "" })).toBe(false);
		expect(isReflection({ ...reflection("dddddddddddd"), timestamp: 42 })).toBe(false);
	});

	it("derives the reflection timestamp from the newest supporting observation", () => {
		const observationsById = new Map<string, { timestamp: string }>([
			["aaaaaaaaaaaa", { timestamp: "2026-05-01 09:00" }],
			["bbbbbbbbbbbb", { timestamp: "2026-05-03 11:00" }],
			["cccccccccccc", { timestamp: "2026-05-02 10:00" }],
		]);

		expect(deriveReflectionTimestamp(["aaaaaaaaaaaa", "bbbbbbbbbbbb"], observationsById)).toBe("2026-05-03 11:00");
		expect(deriveReflectionTimestamp(["aaaaaaaaaaaa", "cccccccccccc"], observationsById)).toBe("2026-05-02 10:00");
		expect(deriveReflectionTimestamp(["aaaaaaaaaaaa"], observationsById)).toBe("2026-05-01 09:00");
		// Unknown ids and empty timestamps never yield a wall-clock fallback.
		expect(deriveReflectionTimestamp(["missing"], observationsById)).toBeUndefined();
		expect(deriveReflectionTimestamp([], observationsById)).toBeUndefined();
		expect(
			deriveReflectionTimestamp(["aaaaaaaaaaaa", "missing"], new Map([["aaaaaaaaaaaa", { timestamp: "" }]])),
		).toBeUndefined();
		// Unknown placeholder timestamps ("????-??-?? ??:??") must not sort above concrete dates.
		expect(
			deriveReflectionTimestamp(
				["aaaaaaaaaaaa", "dddddddddddd"],
				new Map([
					["aaaaaaaaaaaa", { timestamp: "2026-05-01 09:00" }],
					["dddddddddddd", { timestamp: "????-??-?? ??:??" }],
				]),
			),
		).toBe("2026-05-01 09:00");
		expect(
			deriveReflectionTimestamp(["dddddddddddd"], new Map([["dddddddddddd", { timestamp: "????-??-?? ??:??" }]])),
		).toBeUndefined();
	});

	it("accepts non-empty V3 ledger entry data", () => {
		const obsData = { observations: [observation("aaaaaaaaaaaa")], coversUpToId: "raw-1" };
		const refData = { reflections: [reflection("eeeeeeeeeeee", ["aaaaaaaaaaaa"])], coversUpToId: "raw-2" };
		const dropData = { observationIds: ["aaaaaaaaaaaa"], coversUpToId: "ref-entry-1" };

		expect(isObservationsRecordedData(obsData)).toBe(true);
		expect(isReflectionsRecordedData(refData)).toBe(true);
		expect(isObservationsDroppedData(dropData)).toBe(true);
	});

	it("rejects empty ledger entry data so no empty progress entries can be appended", () => {
		expect(isObservationsRecordedData({ observations: [], coversUpToId: "raw-1" })).toBe(false);
		expect(isReflectionsRecordedData({ reflections: [], coversUpToId: "raw-1" })).toBe(false);
		expect(isObservationsDroppedData({ observationIds: [], coversUpToId: "raw-1" })).toBe(false);
	});

	it("builders return undefined for empty arrays and data for non-empty arrays", () => {
		expect(buildObservationsRecordedData([], "raw-1")).toBeUndefined();
		expect(buildReflectionsRecordedData([], "raw-1")).toBeUndefined();
		expect(buildObservationsDroppedData([], "raw-1")).toBeUndefined();

		expect(buildObservationsRecordedData([observation("aaaaaaaaaaaa")], "raw-1")).toEqual({
			observations: [observation("aaaaaaaaaaaa")],
			coversUpToId: "raw-1",
		});
		expect(buildReflectionsRecordedData([reflection("eeeeeeeeeeee", ["aaaaaaaaaaaa"])], "raw-1")).toEqual({
			reflections: [reflection("eeeeeeeeeeee", ["aaaaaaaaaaaa"])],
			coversUpToId: "raw-1",
		});
		expect(buildObservationsDroppedData(["aaaaaaaaaaaa"], "ref-entry-1")).toEqual({
			observationIds: ["aaaaaaaaaaaa"],
			coversUpToId: "ref-entry-1",
		});
	});

	it("recognizes V3 memory entries", () => {
		expect(
			isObservationsRecordedEntry(
				observationsRecordedEntry("om-aaaaaaaaaaaa", {
					observations: [observation("aaaaaaaaaaaa")],
					coversUpToId: "raw-1",
				}),
			),
		).toBe(true);
		expect(
			isReflectionsRecordedEntry(
				reflectionsRecordedEntry("om-eeeeeeeeeeee", {
					reflections: [reflection("eeeeeeeeeeee", ["aaaaaaaaaaaa"])],
					coversUpToId: "raw-1",
				}),
			),
		).toBe(true);
		expect(
			isObservationsDroppedEntry(
				observationsDroppedEntry("om-drop-1", {
					observationIds: ["aaaaaaaaaaaa"],
					coversUpToId: "om-eeeeeeeeeeee",
				}),
			),
		).toBe(true);
	});

	it("accepts flat V3 folded memory details", () => {
		expect(
			isMemoryDetails(
				memoryDetails({
					fullFold: true,
					observations: [observation("aaaaaaaaaaaa")],
					reflections: [reflection("eeeeeeeeeeee", ["aaaaaaaaaaaa"])],
				}),
			),
		).toBe(true);
	});

	it("ignores old V2 and legacy om.* entries and compaction details", () => {
		expect(isObservationsRecordedEntry(oldV2ObservationEntry("v2-entry"))).toBe(false);
		expect(isMemoryDetails(oldV2CompactionDetails())).toBe(false);
		expect(
			isObservationsRecordedEntry({
				...observationsRecordedEntry("legacy-obs", {
					observations: [observation("aaaaaaaaaaaa")],
					coversUpToId: "raw-1",
				}),
				customType: "om.observations.recorded",
			}),
		).toBe(false);
		expect(
			isMemoryDetails({
				...memoryDetails({ fullFold: true }),
				type: "om.folded",
			}),
		).toBe(false);
	});

	it("exports the reflections-superseded custom type constant", () => {
		expect(AMNESIA_REFLECTIONS_SUPERSEDED).toBe("amnesia.reflections.superseded");
	});

	it("accepts valid reflection supersessions: replacement, retraction and reasons", () => {
		expect(isReflectionSupersession({ supersededId: "aaaaaaaaaaaa", replacedById: "bbbbbbbbbbbb" })).toBe(true);
		expect(isReflectionSupersession({ supersededId: "aaaaaaaaaaaa" })).toBe(true);
		expect(isReflectionSupersession({ supersededId: "aaaaaaaaaaaa", reason: "narrowed by later evidence" })).toBe(true);
		expect(
			isReflectionSupersession({
				supersededId: "aaaaaaaaaaaa",
				replacedById: "bbbbbbbbbbbb",
				reason: "superseded",
			}),
		).toBe(true);
	});

	it("rejects invalid reflection supersessions", () => {
		expect(isReflectionSupersession({ supersededId: "not-an-id", replacedById: "bbbbbbbbbbbb" })).toBe(false);
		expect(isReflectionSupersession({ supersededId: "aaaaaaaaaaaa", replacedById: "nope" })).toBe(false);
		expect(isReflectionSupersession({ supersededId: "aaaaaaaaaaaa", reason: "" })).toBe(false);
		expect(isReflectionSupersession({ supersededId: "aaaaaaaaaaaa", reason: 42 })).toBe(false);
		expect(isReflectionSupersession(undefined)).toBe(false);
		expect(isReflectionSupersession({ replacedById: "bbbbbbbbbbbb" })).toBe(false);
		expect(isReflectionSupersession({ supersededId: "aaaaaaaaaaaa", replacedById: "aaaaaaaaaaaa" })).toBe(false);
		expect(isReflectionSupersession({ supersededId: "aaaaaaaaaaaa", reason: "line1\nline2" })).toBe(false);
	});

	it("validates reflection superseded entry data and entries", () => {
		const data = { supersessions: [{ supersededId: "aaaaaaaaaaaa" }], coversUpToId: "raw-1" };
		expect(isReflectionsSupersededData(data)).toBe(true);
		expect(isReflectionsSupersededData({ supersessions: [], coversUpToId: "raw-1" })).toBe(false);
		expect(isReflectionsSupersededData({ supersessions: [{ supersededId: "aaaaaaaaaaaa" }], coversUpToId: "" })).toBe(
			false,
		);
		expect(
			isReflectionsSupersededEntry({
				type: "custom",
				id: "sup-1",
				customType: AMNESIA_REFLECTIONS_SUPERSEDED,
				data,
			}),
		).toBe(true);
		expect(
			isReflectionsSupersededEntry({
				type: "custom",
				id: "sup-2",
				customType: AMNESIA_REFLECTIONS_RECORDED,
				data,
			}),
		).toBe(false);
	});

	it("builds reflections-superseded data only for non-empty supersessions", () => {
		expect(buildReflectionsSupersededData([], "raw-1")).toBeUndefined();
		expect(buildReflectionsSupersededData([{ supersededId: "aaaaaaaaaaaa" }], "")).toBeUndefined();
		expect(
			buildReflectionsSupersededData(
				[{ supersededId: "aaaaaaaaaaaa", replacedById: "bbbbbbbbbbbb", reason: "narrowed" }],
				"raw-1",
			),
		).toEqual({
			supersessions: [{ supersededId: "aaaaaaaaaaaa", replacedById: "bbbbbbbbbbbb", reason: "narrowed" }],
			coversUpToId: "raw-1",
		});
	});
});
