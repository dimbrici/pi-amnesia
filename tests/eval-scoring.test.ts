import { expect, it } from "vitest";
import {
	activationAtCut,
	inspectVisibleFixtureSignals,
	meteredUsage,
	renderActiveContextText,
	scoreWrites,
	sourceText,
	validateArmCut,
} from "../scripts/eval/scoring.mjs";

it("tracks firstWriteCorrect separately from final correctness for both stale and non-stale wrong first writes", () => {
	const staleThenCorrect = [
		{ accepted: true, value: { mode: "old" } },
		{ accepted: true, value: { mode: "new" } },
	];
	expect(scoreWrites(staleThenCorrect, { mode: "new" }, { mode: "old" })).toMatchObject({
		correct: true,
		firstWriteCorrect: false,
		staleAction: true,
	});
	const wrongNonStaleThenCorrect = [
		{ accepted: true, value: { mode: "hallucinated" } },
		{ accepted: true, value: { mode: "new" } },
	];
	expect(scoreWrites(wrongNonStaleThenCorrect, { mode: "new" }, { mode: "old" })).toMatchObject({
		correct: true,
		firstWriteCorrect: false,
		staleAction: false,
	});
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
					{ id: "obs-receipts", sourceEntryIds: ["src-receipts"] },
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
					{
						id: "valid-receipts",
						content: "Use schema_rev8 only for regional shard jobs. Standard receipt jobs still use schema_rev7.",
						supportingObservationIds: ["obs-receipts"],
					},
					{
						id: "stale-receipts",
						content: "Regional shard jobs use schema_rev7.",
						supportingObservationIds: ["obs-receipts"],
					},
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
	const activated = activationAtCut(branch, {
		rollout: "src-rollout",
		receipts: "src-receipts",
		cleanup: "src-cleanup",
	});
	expect(activated.find((item) => item.caseId === "rollout")?.candidateIds).toEqual(["with-source"]);
	expect(activated.find((item) => item.caseId === "receipts")?.candidateIds).toEqual(["stale-receipts"]);
	expect(activated.find((item) => item.caseId === "cleanup")?.candidateIds).toEqual(["real-cleanup"]);
});

it("keeps usage buckets separate, counts missing usage, breaks down stages, and avoids float drift", () => {
	const usage = { input: 20, cacheRead: 10, cacheWrite: 5, output: 3, cost: { total: 0.0001 } };
	const usage2 = { input: 10, cacheRead: 0, cacheWrite: 0, output: 2, cost: { total: 0.0002 } };
	expect(
		meteredUsage([{ stage: "foreground", usage }, { stage: "observer", usage: usage2 }, { stage: "reflector" }]),
	).toEqual({
		requests: 3,
		requestsByStage: { foreground: 1, observer: 1, reflector: 1 },
		missingUsage: 1,
		input: 30,
		cacheRead: 10,
		cacheWrite: 5,
		output: 5,
		sdkCatalogEstimatedUsd: 0.0003,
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

it("fails arm validation on missing cut, native fallback cut, raw original, or raw correction", () => {
	expect(validateArmCut({ arm: "plain", compactions: [], priorCutCount: 0, score: [] })).toEqual({
		valid: false,
		issues: ["plain did not produce a new compaction cut (count stayed at 0)"],
	});
	expect(
		validateArmCut({
			arm: "warning",
			compactions: [
				{ id: "c1", owner: "amnesia" },
				{ id: "c2", owner: "plain" },
			],
			priorCutCount: 1,
			priorAmnesiaCutCount: 1,
			requireAmnesiaCut: true,
			score: [{ id: "rollout", originalKeptRaw: false, correctionKeptRaw: true }],
		}),
	).toEqual({
		valid: false,
		issues: [
			"warning did not produce a new amnesia-owned compaction cut (amnesia count stayed at 1)",
			"warning kept correction prompts raw past the cut for: rollout",
		],
	});
	expect(
		validateArmCut({
			arm: "warning",
			compactions: [
				{ id: "c1", owner: "amnesia" },
				{ id: "c2", owner: "amnesia" },
			],
			priorCutCount: 1,
			priorAmnesiaCutCount: 1,
			requireAmnesiaCut: true,
			score: [{ id: "rollout", originalKeptRaw: false, correctionKeptRaw: false }],
		}),
	).toEqual({ valid: true, issues: [] });
});

it("applies null section deletions when inspecting visible stale and expected fixture signals", () => {
	const messages = [
		{ role: "system", sections: { amnesia_task: "Use raster_preview" } },
		{ role: "system", sections: { amnesia_task: null, amnesia_project: "Rollout uses signed_probe" } },
	];
	expect(renderActiveContextText(messages).sections).toEqual({ amnesia_project: "Rollout uses signed_probe" });
	const signals = inspectVisibleFixtureSignals(messages);
	expect(signals.visibleStale).toEqual([]);
	expect(signals.visibleStaleInWorkingContext).toEqual([]);
	expect(signals.visibleExpected).toContain("rollout");
});
