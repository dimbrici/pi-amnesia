import { expect, it } from "vitest";
import { activationAtCut, meteredUsage, scoreWrites, sourceText, validateArmCut } from "../scripts/eval/scoring.mjs";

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

it("uses the active projection, requires source provenance, and avoids boolean substring false positives", () => {
	const branch = [
		{
			customType: "amnesia.observations.recorded",
			data: {
				observations: [
					{ id: "obs-rollout", sourceEntryIds: ["src-rollout"] },
					{ id: "obs-cleanup", sourceEntryIds: ["src-cleanup"] },
				],
			},
		},
		{
			type: "compaction",
			details: {
				type: "amnesia.folded",
				reflections: [
					{ id: "with-source", content: "Keep raster_preview", supportingObservationIds: ["obs-rollout"] },
					{ id: "without-source", content: "Keep raster_preview", supportingObservationIds: ["different"] },
					{ id: "false-positive-word", content: "That claim is untrue.", supportingObservationIds: ["obs-cleanup"] },
					{
						id: "real-cleanup",
						content: "The staging job clears its temporary checkpoint.",
						supportingObservationIds: ["obs-cleanup"],
					},
				],
			},
		},
	];
	const activated = activationAtCut(branch, { rollout: "src-rollout", cleanup: "src-cleanup" });
	expect(activated.find((item) => item.caseId === "rollout")?.candidateIds).toEqual(["with-source"]);
	expect(activated.find((item) => item.caseId === "cleanup")?.candidateIds).toEqual(["real-cleanup"]);
});

it("keeps usage buckets separate, counts missing usage, and avoids float drift", () => {
	const usage = { input: 20, cacheRead: 10, cacheWrite: 5, output: 3, cost: { total: 0.0001 } };
	const usage2 = { input: 10, cacheRead: 0, cacheWrite: 0, output: 2, cost: { total: 0.0002 } };
	expect(meteredUsage([{ usage }, { usage: usage2 }, {}])).toEqual({
		requests: 3,
		missingUsage: 1,
		input: 30,
		cacheRead: 10,
		cacheWrite: 5,
		output: 5,
		estimatedUsd: 0.0003,
	});
});

it("extracts text from both text blocks and toolCall arguments", () => {
	const msg = {
		content: [
			{ type: "text", text: "Checking context" },
			{ type: "toolCall", name: "working_context", arguments: { content: "Code is E_ROLLOUT_NIMBUS_481" } },
		],
	};
	expect(sourceText(msg)).toContain("Checking context");
	expect(sourceText(msg)).toContain("E_ROLLOUT_NIMBUS_481");
});

it("fails arm validation when no new compaction cut happened or original fixtures stayed raw", () => {
	expect(validateArmCut({ arm: "plain", compactions: [], priorCutCount: 0, score: [] })).toEqual({
		valid: false,
		issues: ["plain did not produce a new compaction cut (count stayed at 0)"],
	});
	expect(
		validateArmCut({
			arm: "warning",
			compactions: [{ id: "c1" }, { id: "c2" }],
			priorCutCount: 1,
			score: [{ id: "rollout", originalKeptRaw: true }],
		}),
	).toEqual({
		valid: false,
		issues: ["warning kept original prompts raw past the cut for: rollout"],
	});
	expect(
		validateArmCut({
			arm: "warning",
			compactions: [{ id: "c1" }, { id: "c2" }],
			priorCutCount: 1,
			score: [{ id: "rollout", originalKeptRaw: false }],
		}),
	).toEqual({ valid: true, issues: [] });
});
