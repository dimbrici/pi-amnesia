import type { AgentTool } from "@earendil-works/pi-agent-core";
import { type Static, Type } from "typebox";
import { type Observation, type Reflection, reflectionToSummaryLine } from "../../session-ledger/index.js";
import { agentLog } from "../log.js";
import { joinOrEmpty, pluralize, runWorkerLoop, type WorkerRunBaseArgs, WorkerStreamError } from "../worker-loop.js";
import {
	coverageTierForObservation,
	observationToDropperLine,
	REFLECTION_COVERAGE_DROP_RANK,
	type ReflectionCoverageTier,
	reflectionCoverageMap,
	summarizeCoverageByRelevance,
	summarizeCoverageByRelevanceForIds,
} from "./coverage.js";
import { observationPoolMetrics } from "./pool.js";
import { DROPPER_SYSTEM } from "./prompts.js";

export type {
	CoverageSummaryByRelevance,
	CoverageTransitionSummaryByRelevance,
	ReflectionCoverageTier,
} from "./coverage.js";
export {
	coverageTierForObservation,
	emptyCoverageSummaryByRelevance,
	observationToDropperLine,
	REFLECTION_COVERAGE_TIERS,
	reflectionCoverageMap,
	reflectionCoverageTierForCount,
	reflectionSupportCounts,
	summarizeCoverageByRelevance,
	summarizeCoverageByRelevanceForIds,
	summarizeCoverageTransitionsByRelevance,
} from "./coverage.js";
export type { ObservationPoolMetrics } from "./pool.js";
export {
	maxDropCountForPool,
	observationPoolFullness,
	observationPoolMetrics,
} from "./pool.js";

export class DropperStreamError extends WorkerStreamError {
	constructor(stopReason: string, errorMessage?: string) {
		super("dropper", stopReason, errorMessage);
		this.name = "DropperStreamError";
	}
}

interface RunDropperArgs extends WorkerRunBaseArgs {
	reflections: Reflection[];
	observations: Observation[];
	targetTokens: number;
}

const RELEVANCE_DROP_RANK: Record<Observation["relevance"], number> = {
	low: 0,
	medium: 1,
	high: 2,
	critical: 3,
};

const DropObservationsSchema = Type.Object({
	ids: Type.Array(Type.String({ minLength: 1 }), { minItems: 1 }),
	reason: Type.Optional(Type.String()),
});

type DropObservationsArgs = Static<typeof DropObservationsSchema>;

function relevanceCounts(observations: readonly Observation[]): Record<Observation["relevance"], number> {
	return observations.reduce<Record<Observation["relevance"], number>>(
		(counts, observation) => {
			counts[observation.relevance]++;
			return counts;
		},
		{ low: 0, medium: 0, high: 0, critical: 0 },
	);
}

export function normalizeDropObservationIds(
	ids: readonly string[] | undefined,
	observations: readonly Observation[],
): string[] | undefined {
	if (!ids || ids.length === 0) return undefined;
	const allowed = new Map(observations.map((observation) => [observation.id, observation]));
	const result: string[] = [];
	const seen = new Set<string>();
	for (const id of ids) {
		const observation = allowed.get(id);
		if (!observation) continue;
		if (seen.has(id)) continue;
		seen.add(id);
		result.push(id);
	}
	return result.length > 0 ? result : undefined;
}

function timestampRank(timestamp: string): number {
	const parsed = Date.parse(timestamp);
	return Number.isFinite(parsed) ? parsed : Number.POSITIVE_INFINITY;
}

export function selectDropCandidates(
	ids: readonly string[],
	observations: readonly Observation[],
	maxDrops: number,
	reflections: readonly Reflection[] = [],
): string[] {
	if (maxDrops <= 0 || ids.length === 0) return [];

	const byId = new Map(observations.map((observation) => [observation.id, observation]));
	const coverageById = reflectionCoverageMap(observations, reflections);
	const firstProposalIndex = new Map<string, number>();
	for (let i = 0; i < ids.length; i++) {
		const id = ids[i];
		if (!firstProposalIndex.has(id)) firstProposalIndex.set(id, i);
	}

	return Array.from(firstProposalIndex.entries())
		.map(([id, index]) => ({ id, index, observation: byId.get(id) }))
		.filter(
			(candidate): candidate is { id: string; index: number; observation: Observation } =>
				candidate.observation !== undefined,
		)
		.sort((a, b) => {
			const coverageDelta =
				REFLECTION_COVERAGE_DROP_RANK[coverageTierForObservation(a.observation, coverageById)] -
				REFLECTION_COVERAGE_DROP_RANK[coverageTierForObservation(b.observation, coverageById)];
			const relevanceDelta =
				RELEVANCE_DROP_RANK[a.observation.relevance] - RELEVANCE_DROP_RANK[b.observation.relevance];
			const ageDelta = timestampRank(a.observation.timestamp) - timestampRank(b.observation.timestamp);
			return coverageDelta || relevanceDelta || ageDelta || a.index - b.index;
		})
		.slice(0, maxDrops)
		.map((candidate) => candidate.id);
}

type DropperRunStats = {
	toolCallCount: number;
	rawRequestedIdsCount: number;
	missingIdsCount: number;
	criticalCandidateIdsCount: number;
	duplicateInRequestCount: number;
	duplicateInRunCount: number;
};

type DropperBatchCounts = {
	added: number;
	missingIdsCount: number;
	criticalCandidateIdsCount: number;
	duplicateInRequestCount: number;
	duplicateInRunCount: number;
};

function recordDropperBatch(options: {
	ids: readonly string[];
	allowed: ReadonlyMap<string, Observation>;
	proposed: Set<string>;
	proposedDropIds: string[];
}): DropperBatchCounts {
	const { ids, allowed, proposed, proposedDropIds } = options;
	const seenInRequest = new Set<string>();
	const counts: DropperBatchCounts = {
		added: 0,
		missingIdsCount: 0,
		criticalCandidateIdsCount: 0,
		duplicateInRequestCount: 0,
		duplicateInRunCount: 0,
	};
	for (const id of ids) {
		const observation = allowed.get(id);
		if (!observation) {
			counts.missingIdsCount++;
			continue;
		}
		if (seenInRequest.has(id)) {
			counts.duplicateInRequestCount++;
			continue;
		}
		seenInRequest.add(id);
		if (proposed.has(id)) {
			counts.duplicateInRunCount++;
			continue;
		}
		proposed.add(id);
		proposedDropIds.push(id);
		if (observation.relevance === "critical") counts.criticalCandidateIdsCount++;
		counts.added++;
	}
	return counts;
}

function buildDropObservationsTool(options: {
	allowed: ReadonlyMap<string, Observation>;
	proposed: Set<string>;
	proposedDropIds: string[];
	maxDropsAllowed: number;
	stats: DropperRunStats;
}): AgentTool<typeof DropObservationsSchema> {
	const { allowed, proposed, proposedDropIds, maxDropsAllowed, stats } = options;
	return {
		name: "drop_observations",
		label: "Drop observations",
		description: "Propose active observation ids that are safe to remove from compacted memory.",
		parameters: DropObservationsSchema,
		execute: async (_id, params: DropObservationsArgs) => {
			stats.toolCallCount++;
			stats.rawRequestedIdsCount += params.ids.length;
			const batch = recordDropperBatch({ ids: params.ids, allowed, proposed, proposedDropIds });
			stats.missingIdsCount += batch.missingIdsCount;
			stats.criticalCandidateIdsCount += batch.criticalCandidateIdsCount;
			stats.duplicateInRequestCount += batch.duplicateInRequestCount;
			stats.duplicateInRunCount += batch.duplicateInRunCount;
			agentLog("dropper.tool_call", {
				toolCallCount: stats.toolCallCount,
				rawRequestedIdsCount: params.ids.length,
				acceptedIdsCount: batch.added,
				missingIdsCount: batch.missingIdsCount,
				criticalCandidateIdsCount: batch.criticalCandidateIdsCount,
				duplicateInRequestCount: batch.duplicateInRequestCount,
				duplicateInRunCount: batch.duplicateInRunCount,
				totalCandidates: proposedDropIds.length,
				maxDropsAllowed,
			});
			return {
				content: [
					{
						type: "text",
						text: `Queued ${batch.added} drop ${pluralize(batch.added, "candidate")}. Candidates this run: ${proposedDropIds.length}. Maximum drops allowed: ${maxDropsAllowed}.`,
					},
				],
				details: { added: batch.added, totalCandidates: proposedDropIds.length, maxDropsAllowed },
			};
		},
	};
}

function buildDropperUserPrompt(options: {
	reflections: readonly Reflection[];
	observations: readonly Observation[];
	coverageById: ReadonlyMap<string, ReflectionCoverageTier>;
	observationTokens: number;
	targetTokens: number;
	fullness: number;
	tokensOverTarget: number;
	maxDropsAllowed: number;
}): string {
	const {
		reflections,
		observations,
		coverageById,
		observationTokens,
		targetTokens,
		fullness,
		tokensOverTarget,
		maxDropsAllowed,
	} = options;
	const fullnessPercent = Math.round(fullness * 100);
	const reflectionLines = joinOrEmpty(reflections.map(reflectionToSummaryLine));
	const observationLines = joinOrEmpty(
		observations.map((observation) =>
			observationToDropperLine(observation, coverageTierForObservation(observation, coverageById)),
		),
	);
	return `CURRENT REFLECTIONS:\n${reflectionLines}\n\nCURRENT OBSERVATIONS:\n${observationLines}\n\nActive observation pool: ~${observationTokens.toLocaleString()} tokens; target: ~${targetTokens.toLocaleString()} tokens; fullness against target: ~${fullnessPercent.toLocaleString()}%; over target by ~${tokensOverTarget.toLocaleString()} tokens.\nMaximum drops allowed this run: ${maxDropsAllowed.toLocaleString()} ${pluralize(maxDropsAllowed, "observation")}. This maximum is sized to move the active pool toward the target if every proposed drop is clearly safe.\nThis maximum is a hard upper bound, not a target. Drop fewer or none if fewer observations are clearly safe.`;
}

function classifyDropperReason(droppedCount: number, toolCallCount: number, candidateCount: number): string {
	if (droppedCount > 0) return "selected_nonempty";
	if (toolCallCount === 0) return "no_tool_call";
	return candidateCount === 0 ? "all_filtered" : "selected_empty";
}

export async function runDropper(args: RunDropperArgs): Promise<string[] | undefined> {
	const { reflections, observations, targetTokens } = args;
	if (observations.length === 0) return undefined;

	const metrics = observationPoolMetrics(observations, targetTokens);
	const { observationTokens, fullness, tokensOverTarget, maxDropsAllowed } = metrics;
	const coverageById = reflectionCoverageMap(observations, reflections);
	agentLog("dropper.agent_start", {
		activeObservationCount: observations.length,
		reflectionCount: reflections.length,
		observationTokens,
		targetTokens,
		tokensOverTarget,
		fullness,
		maxDropsAllowed,
		relevanceCounts: relevanceCounts(observations),
		coverageSummaryByRelevance: summarizeCoverageByRelevance(observations, coverageById),
	});
	if (maxDropsAllowed <= 0) {
		agentLog("dropper.result", {
			reason: "not_over_target",
			toolCallCount: 0,
			rawRequestedIdsCount: 0,
			acceptedCandidateCount: 0,
			selectedDropsCount: 0,
			selectedDropTokens: 0,
			selectedCoverageSummaryByRelevance: summarizeCoverageByRelevanceForIds([], observations, coverageById),
			maxDropsAllowed,
		});
		return undefined;
	}

	const proposedDropIds: string[] = [];
	const proposed = new Set<string>();
	const allowed = new Map(observations.map((observation) => [observation.id, observation]));
	const stats: DropperRunStats = {
		toolCallCount: 0,
		rawRequestedIdsCount: 0,
		missingIdsCount: 0,
		criticalCandidateIdsCount: 0,
		duplicateInRequestCount: 0,
		duplicateInRunCount: 0,
	};
	const tool = buildDropObservationsTool({ allowed, proposed, proposedDropIds, maxDropsAllowed, stats });

	const { streamError } = await runWorkerLoop({
		agentName: "dropper",
		systemPrompt: DROPPER_SYSTEM,
		userText: buildDropperUserPrompt({
			reflections,
			observations,
			coverageById,
			observationTokens,
			targetTokens,
			fullness,
			tokensOverTarget,
			maxDropsAllowed,
		}),
		tool: tool as AgentTool<any>,
		args,
	});
	const droppedIds = selectDropCandidates(proposedDropIds, observations, maxDropsAllowed, reflections);
	if (droppedIds.length === 0 && streamError) {
		throw new DropperStreamError(streamError.stopReason, streamError.errorMessage);
	}
	const selectedDropTokens = droppedIds.reduce((sum, id) => sum + (allowed.get(id)?.tokenCount ?? 0), 0);
	agentLog("dropper.result", {
		reason: classifyDropperReason(droppedIds.length, stats.toolCallCount, proposedDropIds.length),
		...stats,
		acceptedCandidateCount: proposedDropIds.length,
		selectedDropsCount: droppedIds.length,
		selectedDropTokens,
		selectedCoverageSummaryByRelevance: summarizeCoverageByRelevanceForIds(droppedIds, observations, coverageById),
		maxDropsAllowed,
	});
	return droppedIds.length > 0 ? droppedIds : undefined;
}
