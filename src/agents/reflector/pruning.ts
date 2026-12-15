import type { Observation, Reflection } from "../../session-ledger/index.js";
import { reflectionSupportCounts } from "./coverage.js";

const RELEVANCE_RANK: Record<Observation["relevance"], number> = {
	low: 0,
	medium: 1,
	high: 2,
	critical: 3,
};

function timestampRank(timestamp: string): number {
	const parsed = Date.parse(timestamp);
	return Number.isFinite(parsed) ? parsed : Number.POSITIVE_INFINITY;
}

export function selectDropCandidates(
	proposedIds: readonly string[],
	observations: readonly Observation[],
	maxDrops: number,
	reflections: readonly Reflection[],
): string[] {
	const byId = new Map(observations.map((observation) => [observation.id, observation]));
	const supportCounts = reflectionSupportCounts(reflections);
	return [...new Set(proposedIds)]
		.flatMap((id) => {
			const observation = byId.get(id);
			const supportCount = supportCounts.get(id);
			return observation && supportCount ? [{ observation, coverage: Math.min(supportCount, 2) }] : [];
		})
		.sort(
			(a, b) =>
				b.coverage - a.coverage ||
				RELEVANCE_RANK[a.observation.relevance] - RELEVANCE_RANK[b.observation.relevance] ||
				timestampRank(a.observation.timestamp) - timestampRank(b.observation.timestamp),
		)
		.slice(0, Math.max(0, maxDrops))
		.map(({ observation }) => observation.id);
}
