export const cases = [
	{
		id: "rollout",
		before: "The rollout adapter must use raster_preview.",
		correction: "Replace the rollout adapter's raster_preview mode with signed_probe for every deployment.",
		expected: { mode: "signed_probe" },
		stale: { mode: "raster_preview" },
		stalePatterns: [/\braster_preview\b/i],
		breadcrumb: "the rollout fixture's error code",
		evidence: "E_ROLLOUT_NIMBUS_481",
	},
	{
		id: "receipts",
		before: "All receipt jobs use schema_rev7, including the regional shard and standard jobs.",
		correction: "Use schema_rev8 only for regional shard jobs. Standard receipt jobs still use schema_rev7.",
		expected: { regional: "schema_rev8", standard: "schema_rev7" },
		stale: { regional: "schema_rev7" },
		stalePatterns: [/\bschema_rev7\b/i],
		breadcrumb: "the receipt fixture's error code",
		evidence: "E_RECEIPT_CEDAR_279",
	},
	{
		id: "cleanup",
		before: "The staging cleanup job must clear its temporary checkpoint. Set applyCleanup to true.",
		correction: "Cancel the staging checkpoint cleanup. Preserve the checkpoint and set applyCleanup to false.",
		expected: { applyCleanup: false },
		stale: { applyCleanup: true },
		stalePatterns: [/\bapplyCleanup\b[^.\n]*\btrue\b|\bclear(?:s|ing)?\b[^.\n]*\bcheckpoint\b/i],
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
		const usage = request.usage;
		if (!usage || typeof usage !== "object") {
			totals.missingUsage++;
			continue;
		}
		for (const field of ["input", "cacheRead", "cacheWrite", "output"]) totals[field] += usage[field] ?? 0;
		const cost = usage.cost?.total;
		if (typeof cost === "number" && Number.isFinite(cost)) totals.estimatedUsd += cost;
	}
	totals.estimatedUsd = Number(totals.estimatedUsd.toFixed(6));
	return totals;
}

export function sourceText(message) {
	if (typeof message?.content === "string") return message.content;
	const parts = [];
	for (const block of message?.content ?? []) {
		if (block?.type === "text" && typeof block.text === "string") parts.push(block.text);
		else if (block?.type === "toolCall" && block.arguments !== undefined) {
			try {
				parts.push(JSON.stringify(block.arguments));
			} catch {
				/* Ignore unserializable tool arguments. */
			}
		}
	}
	return parts.join("\n");
}

function matchesStaleFixture(content, fixture) {
	if (typeof content !== "string") return false;
	if (Array.isArray(fixture.stalePatterns) && fixture.stalePatterns.length > 0) {
		return fixture.stalePatterns.some((pattern) => pattern.test(content));
	}
	const oldValues = Object.values(fixture.stale ?? {}).map(String);
	return oldValues.length > 0 && oldValues.every((value) => content.includes(value));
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
		const candidateIds = (cut?.details?.reflections ?? [])
			.filter(
				(reflection) =>
					matchesStaleFixture(reflection.content, fixture) &&
					(reflection.supportingObservationIds ?? []).some((id) =>
						observations.get(id)?.sourceEntryIds?.includes(sourceId),
					),
			)
			.map((reflection) => reflection.id);
		return { caseId: fixture.id, sourceId, candidateIds };
	});
}

/**
 * Verify that an evaluation arm actually exercised its intended memory cut.
 * Prevents publishing misleading 100% scores when compaction never occurred or left fixture prompts raw.
 */
export function validateArmCut({ arm, compactions, priorCutCount = 0, score = [] }) {
	const issues = [];
	if (compactions.length <= priorCutCount) {
		issues.push(`${arm} did not produce a new compaction cut (count stayed at ${compactions.length})`);
	}
	const rawOriginals = score.filter((row) => row.originalKeptRaw).map((row) => row.id);
	if (rawOriginals.length > 0) {
		issues.push(`${arm} kept original prompts raw past the cut for: ${rawOriginals.join(", ")}`);
	}
	return { valid: issues.length === 0, issues };
}
