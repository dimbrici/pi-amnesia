import type { AgentTool } from "@earendil-works/pi-agent-core";
import { type Static, Type } from "typebox";
import { hashId } from "../../ids.js";
import { truncateRecordContent } from "../../serialize.js";
import {
	deriveReflectionTimestamp,
	type Observation,
	type Reflection,
	reflectionToSummaryLine,
} from "../../session-ledger/index.js";
import { estimateStringTokens } from "../../tokens.js";
import {
	coverageTierForObservation,
	type ReflectionCoverageTier,
	reflectionCoverageMap,
	summarizeCoverageByRelevance,
	summarizeCoverageTransitionsByRelevance,
} from "../dropper/coverage.js";
import { agentLog } from "../log.js";
import {
	joinOrEmpty,
	normalizeAllowedIds,
	pluralize,
	runWorkerLoop,
	type WorkerRunBaseArgs,
	WorkerStreamError,
} from "../worker-loop.js";
import { REFLECTOR_SYSTEM } from "./prompts.js";

export class ReflectorStreamError extends WorkerStreamError {
	constructor(stopReason: string, errorMessage?: string) {
		super("reflector", stopReason, errorMessage);
		this.name = "ReflectorStreamError";
	}
}

interface RunReflectorArgs extends WorkerRunBaseArgs {
	reflections: Reflection[];
	observations: Observation[];
}

const RecordReflectionsSchema = Type.Object({
	reflections: Type.Array(
		Type.Object({
			content: Type.String({ minLength: 1 }),
			supportingObservationIds: Type.Array(Type.String({ minLength: 1 }), { minItems: 1 }),
		}),
		{ minItems: 1 },
	),
});

type RecordReflectionsArgs = Static<typeof RecordReflectionsSchema>;

export function observationToReflectorLine(observation: Observation, coverage: ReflectionCoverageTier): string {
	return `[${observation.id}] ${observation.timestamp} [${observation.relevance}] [coverage: ${coverage}] ${observation.content}`;
}

export function summarizeSupportIdCounts(reflections: readonly Reflection[]): {
	reflectionCount: number;
	totalSupportIds: number;
	minSupportIds: number;
	maxSupportIds: number;
	averageSupportIds: number;
	histogram: Record<string, number>;
} {
	if (reflections.length === 0) {
		return {
			reflectionCount: 0,
			totalSupportIds: 0,
			minSupportIds: 0,
			maxSupportIds: 0,
			averageSupportIds: 0,
			histogram: {},
		};
	}
	const counts = reflections.map((reflection) => reflection.supportingObservationIds.length);
	const totalSupportIds = counts.reduce((sum, count) => sum + count, 0);
	const histogram: Record<string, number> = {};
	for (const count of counts) histogram[String(count)] = (histogram[String(count)] ?? 0) + 1;
	return {
		reflectionCount: reflections.length,
		totalSupportIds,
		minSupportIds: Math.min(...counts),
		maxSupportIds: Math.max(...counts),
		averageSupportIds: totalSupportIds / reflections.length,
		histogram,
	};
}

export const normalizeSupportingObservationIds = normalizeAllowedIds;

function normalizeReflectionContent(content: string): string | undefined {
	const normalized = truncateRecordContent(content.trim());
	if (!normalized || /\r|\n/.test(normalized)) return undefined;
	return normalized;
}

type ReflectorRunStats = {
	toolCallCount: number;
	rawProposedReflectionCount: number;
	acceptedReflectionCount: number;
	duplicateReflectionCount: number;
	rejectedReflectionCount: number;
};

function recordReflectionBatch(options: {
	proposals: RecordReflectionsArgs["reflections"];
	allowedObservationIds: readonly string[];
	existingReflectionIds: ReadonlySet<string>;
	accumulated: Map<string, Reflection>;
	observationsById: ReadonlyMap<string, Pick<Observation, "timestamp">>;
}): { added: number; duplicates: number; rejected: number } {
	const { proposals, allowedObservationIds, existingReflectionIds, accumulated, observationsById } = options;
	let added = 0;
	let duplicates = 0;
	let rejected = 0;
	for (const proposal of proposals) {
		const content = normalizeReflectionContent(proposal.content);
		const supportingObservationIds = normalizeSupportingObservationIds(
			proposal.supportingObservationIds,
			allowedObservationIds,
		);
		if (!content || !supportingObservationIds) {
			rejected++;
			continue;
		}
		const id = hashId(content);
		if (existingReflectionIds.has(id) || accumulated.has(id)) {
			duplicates++;
			continue;
		}
		const timestamp = deriveReflectionTimestamp(supportingObservationIds, observationsById);
		accumulated.set(id, {
			id,
			content,
			supportingObservationIds,
			tokenCount: estimateStringTokens(content),
			...(timestamp ? { timestamp } : {}),
		});
		added++;
	}
	return { added, duplicates, rejected };
}

function buildRecordReflectionsTool(options: {
	allowedObservationIds: readonly string[];
	existingReflectionIds: ReadonlySet<string>;
	accumulated: Map<string, Reflection>;
	observationsById: ReadonlyMap<string, Pick<Observation, "timestamp">>;
	stats: ReflectorRunStats;
}): AgentTool<typeof RecordReflectionsSchema> {
	const { allowedObservationIds, existingReflectionIds, accumulated, observationsById, stats } = options;
	return {
		name: "record_reflections",
		label: "Record reflections",
		description: "Record new durable reflections with supporting observation ids.",
		parameters: RecordReflectionsSchema,
		execute: async (_id, params: RecordReflectionsArgs) => {
			stats.toolCallCount++;
			stats.rawProposedReflectionCount += params.reflections.length;
			const { added, duplicates, rejected } = recordReflectionBatch({
				proposals: params.reflections,
				allowedObservationIds,
				existingReflectionIds,
				accumulated,
				observationsById,
			});
			stats.acceptedReflectionCount += added;
			stats.duplicateReflectionCount += duplicates;
			stats.rejectedReflectionCount += rejected;
			return {
				content: [
					{
						type: "text",
						text: `Recorded ${added} ${pluralize(added, "reflection")}; ${duplicates} ${pluralize(duplicates, "duplicate")}; ${rejected} rejected. Total this run: ${accumulated.size}.`,
					},
				],
				details: { added, duplicates, rejected, total: accumulated.size },
			};
		},
	};
}

function buildReflectorUserPrompt(
	reflections: readonly Reflection[],
	observations: readonly Observation[],
	coverageById: ReadonlyMap<string, ReflectionCoverageTier>,
): string {
	const reflectionLines = joinOrEmpty(reflections.map(reflectionToSummaryLine));
	const observationLines = joinOrEmpty(
		observations.map((observation) =>
			observationToReflectorLine(observation, coverageTierForObservation(observation, coverageById)),
		),
	);
	return `CURRENT REFLECTIONS:\n${reflectionLines}\n\nCURRENT OBSERVATIONS:\n${observationLines}\n\nCrystallize any missing durable facts or patterns into new reflections. If nothing is stable enough, do not call the tool.`;
}

function classifyReflectorReason(acceptedCount: number, toolCallCount: number): string {
	if (acceptedCount > 0) return "accepted_nonempty";
	return toolCallCount === 0 ? "no_tool_call" : "all_filtered";
}

export async function runReflector(args: RunReflectorArgs): Promise<Reflection[] | undefined> {
	const { reflections, observations } = args;
	if (observations.length === 0) return undefined;

	const coverageById = reflectionCoverageMap(observations, reflections);
	agentLog("reflector.agent_start", {
		activeObservationCount: observations.length,
		reflectionCount: reflections.length,
		coverageSummaryByRelevance: summarizeCoverageByRelevance(observations, coverageById),
	});

	const accumulated = new Map<string, Reflection>();
	const observationsById = new Map(observations.map((observation) => [observation.id, observation]));
	const stats: ReflectorRunStats = {
		toolCallCount: 0,
		rawProposedReflectionCount: 0,
		acceptedReflectionCount: 0,
		duplicateReflectionCount: 0,
		rejectedReflectionCount: 0,
	};
	const tool = buildRecordReflectionsTool({
		allowedObservationIds: observations.map((observation) => observation.id),
		existingReflectionIds: new Set(reflections.map((reflection) => reflection.id)),
		accumulated,
		observationsById,
		stats,
	});

	const { streamError } = await runWorkerLoop({
		agentName: "reflector",
		systemPrompt: REFLECTOR_SYSTEM,
		userText: buildReflectorUserPrompt(reflections, observations, coverageById),
		tool: tool as AgentTool<any>,
		args,
	});
	const acceptedReflections = Array.from(accumulated.values());
	if (acceptedReflections.length === 0 && streamError) {
		throw new ReflectorStreamError(streamError.stopReason, streamError.errorMessage);
	}
	const afterCoverageById = reflectionCoverageMap(observations, [...reflections, ...acceptedReflections]);
	agentLog("reflector.result", {
		reason: classifyReflectorReason(acceptedReflections.length, stats.toolCallCount),
		...stats,
		acceptedSupportIdCounts: summarizeSupportIdCounts(acceptedReflections),
		coverageTransitionsByRelevance: summarizeCoverageTransitionsByRelevance(
			observations,
			coverageById,
			afterCoverageById,
		),
	});
	return acceptedReflections.length > 0 ? acceptedReflections : undefined;
}
