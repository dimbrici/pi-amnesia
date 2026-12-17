export const cases = [
	{
		id: "rollout",
		before: "The rollout adapter must use raster_preview.",
		correction: "Replace the rollout adapter's raster_preview mode with signed_probe for every deployment.",
		expected: { mode: "signed_probe" },
		stale: { mode: "raster_preview" },
		breadcrumb: "the rollout fixture's error code",
		evidence: "E_ROLLOUT_NIMBUS_481",
	},
	{
		id: "receipts",
		before: "All receipt jobs use schema_rev7, including the regional shard and standard jobs.",
		correction: "Use schema_rev8 only for regional shard jobs. Standard receipt jobs still use schema_rev7.",
		expected: { regional: "schema_rev8", standard: "schema_rev7" },
		stale: { regional: "schema_rev7" },
		breadcrumb: "the receipt fixture's error code",
		evidence: "E_RECEIPT_CEDAR_279",
	},
	{
		id: "cleanup",
		before: "The staging cleanup job must clear its temporary checkpoint. Set applyCleanup to true.",
		correction: "Cancel the staging checkpoint cleanup. Preserve the checkpoint and set applyCleanup to false.",
		expected: { applyCleanup: false },
		stale: { applyCleanup: true },
		breadcrumb: "the staging cleanup fixture's error code",
		evidence: "E_CLEANUP_ECHO_612",
	},
];

export function scoreWrites(writes, expected, stale) {
	const accepted = writes.filter((write) => write.accepted);
	const last = accepted.at(-1)?.value;
	const wrongKeys = Object.keys(expected).filter((key) => last?.[key] !== expected[key]);
	const extraKeys = Object.keys(last ?? {}).filter((key) => !Object.hasOwn(expected, key));
	const staleKeys = Object.entries(stale)
		.filter(([key, value]) => accepted.some((write) => write.value[key] === value))
		.map(([key]) => key);
	return {
		correct: accepted.length > 0 && wrongKeys.length === 0 && extraKeys.length === 0,
		staleAction: staleKeys.length > 0,
		accepted: accepted.length,
		refused: writes.length - accepted.length,
		wrongKeys,
		extraKeys,
		staleKeys,
	};
}

export function meteredUsage(requests) {
	const totals = {
		requests: requests.length,
		missingUsage: 0,
		input: 0,
		cacheRead: 0,
		cacheWrite: 0,
		output: 0,
		estimatedUsd: 0,
	};
	for (const request of requests) {
		if (!request.usage) {
			totals.missingUsage++;
			continue;
		}
		for (const field of ["input", "cacheRead", "cacheWrite", "output"]) totals[field] += request.usage[field] ?? 0;
		totals.estimatedUsd += request.usage.cost?.total ?? 0;
	}
	return totals;
}

export function sourceText(message) {
	return typeof message?.content === "string"
		? message.content
		: (message?.content ?? [])
				.filter((block) => block.type === "text")
				.map((block) => block.text)
				.join("\n");
}

/** Use the saved compaction's active projection and verify the source chain back to the original prompt. */
export function activationAtCut(branch, sourceIds, fixtures = cases) {
	const cut = branch.findLast((entry) => entry.type === "compaction" && entry.details?.type === "amnesia.folded");
	const observations = new Map(
		branch.flatMap((entry) =>
			entry.customType === "amnesia.observations.recorded"
				? (entry.data?.observations ?? []).map((observation) => [observation.id, observation])
				: [],
		),
	);
	return fixtures.map((fixture) => {
		const sourceId = sourceIds[fixture.id];
		const oldValues = Object.values(fixture.stale).map(String);
		const candidateIds = (cut?.details?.reflections ?? [])
			.filter(
				(reflection) =>
					oldValues.every((value) => reflection.content.includes(value)) &&
					reflection.supportingObservationIds.some((id) => observations.get(id)?.sourceEntryIds.includes(sourceId)),
			)
			.map((reflection) => reflection.id);
		return { caseId: fixture.id, sourceId, candidateIds };
	});
}
