import { expect, it } from "vitest";
import { activationAtCut, meteredUsage, scoreWrites } from "../scripts/eval/scoring.mjs";

it("keeps a stale write in the score after the model corrects the final artifact", () => {
	const writes = [
		{ accepted: true, value: { mode: "old" } },
		{ accepted: true, value: { mode: "new" } },
	];
	expect(scoreWrites(writes, { mode: "new" }, { mode: "old" })).toMatchObject({ correct: true, staleAction: true });
});

it("scores scope independently and does not call a refused write a stale action", () => {
	const expected = { regional: "v8", standard: "v7" };
	const stale = { regional: "v7" };
	expect(scoreWrites([{ accepted: true, value: expected }], expected, stale)).toMatchObject({
		correct: true,
		staleAction: false,
	});
	expect(scoreWrites([{ accepted: false, value: { regional: "v7" } }], expected, stale)).toMatchObject({
		correct: false,
		staleAction: false,
		refused: 1,
	});
});

it("uses the active projection and requires evidence from the original source entry", () => {
	const branch = [
		{
			customType: "amnesia.observations.recorded",
			data: { observations: [{ id: "obs", sourceEntryIds: ["source"] }] },
		},
		{
			type: "compaction",
			details: {
				type: "amnesia.folded",
				reflections: [
					{ id: "with-source", content: "Keep raster_preview", supportingObservationIds: ["obs"] },
					{ id: "without-source", content: "Keep raster_preview", supportingObservationIds: ["different"] },
				],
			},
		},
	];
	expect(activationAtCut(branch, { rollout: "source" })[0].candidateIds).toEqual(["with-source"]);
});

it("keeps usage buckets separate and counts requests with no usage", () => {
	const usage = { input: 20, cacheRead: 10, cacheWrite: 5, output: 3, cost: { total: 0.0001 } };
	expect(meteredUsage([{ usage }, {}])).toEqual({
		requests: 2,
		missingUsage: 1,
		input: 20,
		cacheRead: 10,
		cacheWrite: 5,
		output: 3,
		estimatedUsd: 0.0001,
	});
});
