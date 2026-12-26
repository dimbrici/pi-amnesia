import type { AgentTool } from "@earendil-works/pi-agent-core";
import { type Static, Type } from "typebox";
import { hashId } from "../../ids.js";
import { nowTimestamp, truncateRecordContent } from "../../serialize.js";
import {
	deriveReflectionTimestamp,
	type Observation,
	type Reflection,
	type ReflectionSupersession,
	reflectionToSummaryLine,
} from "../../session-ledger/index.js";
import { estimateStringTokens } from "../../tokens.js";
import type { BlockName, FoldedWorkingContext, WorkingContextEdit } from "../../working-context/index.js";
import { agentLog } from "../log.js";
import {
	joinOrEmpty,
	normalizeAllowedIds,
	pluralize,
	runWorkerLoop,
	type WorkerRunBaseArgs,
	WorkerStreamError,
} from "../worker-loop.js";
import {
	coverageTierForObservation,
	type ReflectionCoverageTier,
	reflectionCoverageMap,
	summarizeCoverageByRelevance,
	summarizeCoverageTransitionsByRelevance,
} from "./coverage.js";
import {
	compileReflectionPinEdits,
	formatWorkingContextSection,
	isManagedBlockName,
	REFLECTOR_CURATION_SYSTEM,
	type ReflectionPinRequest,
} from "./curation.js";
import { REFLECTOR_PRUNING_SYSTEM, REFLECTOR_SYSTEM } from "./prompts.js";

export class ReflectorStreamError extends WorkerStreamError {
	constructor(stopReason: string, errorMessage?: string) {
		super("reflector", stopReason, errorMessage);
		this.name = "ReflectorStreamError";
	}
}

export interface RunReflectorArgs extends WorkerRunBaseArgs {
	reflections: Reflection[];
	/**
	 * Full active reflection set at the branch tip (before worker memory bounding).
	 * Used to validate existing working-context pins so active reflections omitted from the
	 * bounded prompt are never falsely retired as superseded/retracted.
	 */
	allActiveReflections?: readonly Reflection[];
	observations: Observation[];
	maxObservationDrops?: number;
	workingContext?: FoldedWorkingContext;
	recallCounts?: ReadonlyMap<string, number>;
	workingContextLimits?: Readonly<Record<BlockName, number>>;
	timestamp?: () => string;
}

export type ReflectorResult = {
	reflections: Reflection[];
	supersessions: ReflectionSupersession[];
	proposedObservationDropIds?: string[];
	workingContextEdits?: WorkingContextEdit[];
};

const PinBlockSchema = Type.Union([Type.Literal("project"), Type.Literal("user"), Type.Literal("task")]);

const RecordReflectionsSchema = Type.Object({
	reflections: Type.Optional(
		Type.Array(
			Type.Object({
				content: Type.String({ minLength: 1 }),
				supportingObservationIds: Type.Array(Type.String({ minLength: 1 }), { minItems: 1 }),
				supersedes: Type.Optional(
					Type.Array(Type.String({ minLength: 1 }), {
						description:
							"Existing reflection ids replaced or refined by this reflection. Use only ids from CURRENT REFLECTIONS.",
					}),
				),
				supersessionReason: Type.Optional(
					Type.String({
						minLength: 1,
						description: "Brief reason why the listed existing reflections are superseded.",
					}),
				),
				pin: Type.Optional(
					Type.Union([Type.Literal("project"), Type.Literal("user"), Type.Literal("task")], {
						description:
							"Optional working-context block (project, user, or task) to pin this reflection into so it stays visible in the system prompt across compactions.",
					}),
				),
			}),
		),
	),
	retractions: Type.Optional(
		Type.Array(
			Type.Object({
				reflectionId: Type.String({ minLength: 1 }),
				reason: Type.Optional(Type.String({ minLength: 1 })),
			}),
			{
				description:
					"Existing reflection ids from CURRENT REFLECTIONS that are no longer true or no longer relevant and need no replacement.",
			},
		),
	),
	dropObservationIds: Type.Optional(
		Type.Array(Type.String({ minLength: 1 }), {
			description:
				"When pruning is enabled, propose observation ids whose durable meaning is preserved by a surviving reflection.",
		}),
	),
	pinReflections: Type.Optional(
		Type.Array(
			Type.Object({
				reflectionId: Type.String({ minLength: 1 }),
				block: PinBlockSchema,
			}),
			{
				description:
					"Optional existing active reflection ids from CURRENT REFLECTIONS to pin into project, user, or task.",
			},
		),
	),
	unpinReflectionIds: Type.Optional(
		Type.Array(Type.String({ minLength: 1 }), {
			description: "Optional pinned reflection ids to unpin from working context (for example completed task items).",
		}),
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
	acceptedSupersessionCount: number;
	rejectedSupersessionCount: number;
};

function normalizeReason(reason: string | undefined): string | undefined {
	if (!reason) return undefined;
	const trimmed = truncateRecordContent(reason.trim());
	return trimmed && !/\r|\n/.test(trimmed) ? trimmed : undefined;
}

function recordReplacementSupersessions(options: {
	supersedeIds: readonly string[] | undefined;
	replacedById: string;
	reason: string | undefined;
	existingReflectionIds: ReadonlySet<string>;
	supersessionsById: Map<string, ReflectionSupersession>;
}): { accepted: number; rejected: number } {
	const { supersedeIds, replacedById, reason, existingReflectionIds, supersessionsById } = options;
	if (!supersedeIds || supersedeIds.length === 0) return { accepted: 0, rejected: 0 };
	let accepted = 0;
	let rejected = 0;
	for (const rawId of supersedeIds) {
		const id = rawId.trim();
		if (!existingReflectionIds.has(id) || id === replacedById) {
			rejected++;
			continue;
		}
		if (supersessionsById.has(id)) continue;
		supersessionsById.set(id, { supersededId: id, replacedById, ...(reason ? { reason } : {}) });
		accepted++;
	}
	return { accepted, rejected };
}

function recordRetractionBatch(options: {
	retractions: RecordReflectionsArgs["retractions"];
	existingReflectionIds: ReadonlySet<string>;
	supersessionsById: Map<string, ReflectionSupersession>;
}): { accepted: number; rejected: number } {
	const { retractions, existingReflectionIds, supersessionsById } = options;
	if (!retractions || retractions.length === 0) return { accepted: 0, rejected: 0 };
	let accepted = 0;
	let rejected = 0;
	for (const item of retractions) {
		const id = item.reflectionId.trim();
		if (!existingReflectionIds.has(id)) {
			rejected++;
			continue;
		}
		if (supersessionsById.has(id)) continue;
		const reason = normalizeReason(item.reason);
		supersessionsById.set(id, { supersededId: id, ...(reason ? { reason } : {}) });
		accepted++;
	}
	return { accepted, rejected };
}

function recordReflectionBatch(options: {
	proposals: RecordReflectionsArgs["reflections"];
	allowedObservationIds: readonly string[];
	existingReflectionIds: ReadonlySet<string>;
	accumulated: Map<string, Reflection>;
	supersessionsById: Map<string, ReflectionSupersession>;
	observationsById: ReadonlyMap<string, Pick<Observation, "timestamp">>;
	requestedPins: ReflectionPinRequest[];
}): {
	added: number;
	addedIds: string[];
	duplicates: number;
	rejected: number;
	superseded: number;
	rejectedSupersessions: number;
} {
	const {
		proposals,
		allowedObservationIds,
		existingReflectionIds,
		accumulated,
		supersessionsById,
		observationsById,
		requestedPins,
	} = options;
	if (!proposals || proposals.length === 0) {
		return { added: 0, addedIds: [], duplicates: 0, rejected: 0, superseded: 0, rejectedSupersessions: 0 };
	}
	let added = 0;
	const addedIds: string[] = [];
	let duplicates = 0;
	let rejected = 0;
	let superseded = 0;
	let rejectedSupersessions = 0;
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
			if (isManagedBlockName(proposal.pin)) requestedPins.push({ reflectionId: id, block: proposal.pin });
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
		addedIds.push(id);
		if (isManagedBlockName(proposal.pin)) requestedPins.push({ reflectionId: id, block: proposal.pin });
		const sup = recordReplacementSupersessions({
			supersedeIds: proposal.supersedes,
			replacedById: id,
			reason: normalizeReason(proposal.supersessionReason),
			existingReflectionIds,
			supersessionsById,
		});
		superseded += sup.accepted;
		rejectedSupersessions += sup.rejected;
	}
	return { added, addedIds, duplicates, rejected, superseded, rejectedSupersessions };
}

function buildRecordReflectionsTool(options: {
	allowedObservationIds: readonly string[];
	existingReflectionIds: ReadonlySet<string>;
	accumulated: Map<string, Reflection>;
	supersessionsById: Map<string, ReflectionSupersession>;
	observationsById: ReadonlyMap<string, Pick<Observation, "timestamp">>;
	proposedObservationDrops: Set<string>;
	requestedPins: ReflectionPinRequest[];
	unpinReflectionIds: Set<string>;
	stats: ReflectorRunStats;
}): AgentTool<typeof RecordReflectionsSchema> {
	const {
		allowedObservationIds,
		existingReflectionIds,
		accumulated,
		supersessionsById,
		observationsById,
		proposedObservationDrops,
		requestedPins,
		unpinReflectionIds,
		stats,
	} = options;
	return {
		name: "record_reflections",
		label: "Record reflections",
		description:
			"Record new durable reflections with supporting observation ids, supersede or retract stale reflections, and optionally pin/unpin reflections in working context.",
		parameters: RecordReflectionsSchema,
		execute: async (_id, params: RecordReflectionsArgs) => {
			stats.toolCallCount++;
			stats.rawProposedReflectionCount += params.reflections?.length ?? 0;
			const pinsBefore = requestedPins.length;
			const unpinsBefore = unpinReflectionIds.size;
			const batch = recordReflectionBatch({
				proposals: params.reflections,
				allowedObservationIds,
				existingReflectionIds,
				accumulated,
				supersessionsById,
				observationsById,
				requestedPins,
			});
			const retractions = recordRetractionBatch({
				retractions: params.retractions,
				existingReflectionIds,
				supersessionsById,
			});
			for (const id of params.dropObservationIds ?? []) {
				if (observationsById.has(id)) proposedObservationDrops.add(id);
			}
			for (const item of params.pinReflections ?? []) {
				const id = item.reflectionId.trim();
				if (isManagedBlockName(item.block) && (existingReflectionIds.has(id) || accumulated.has(id))) {
					requestedPins.push({ reflectionId: id, block: item.block });
				}
			}
			for (const rawId of params.unpinReflectionIds ?? []) {
				const id = rawId.trim();
				if (id) unpinReflectionIds.add(id);
			}
			stats.acceptedReflectionCount += batch.added;
			stats.duplicateReflectionCount += batch.duplicates;
			stats.rejectedReflectionCount += batch.rejected;
			const totalSuperseded = batch.superseded + retractions.accepted;
			const totalRejectedSup = batch.rejectedSupersessions + retractions.rejected;
			stats.acceptedSupersessionCount += totalSuperseded;
			stats.rejectedSupersessionCount += totalRejectedSup;
			const recordedIdsNote = batch.addedIds.length > 0 ? ` Recorded ids: ${batch.addedIds.join(", ")}.` : "";
			const pinsQueued = requestedPins.length - pinsBefore;
			const unpinsQueued = unpinReflectionIds.size - unpinsBefore;
			const pinNote =
				pinsQueued > 0 || unpinsQueued > 0
					? ` Queued ${pinsQueued} ${pluralize(pinsQueued, "pin")}, ${unpinsQueued} ${pluralize(unpinsQueued, "unpin")}.`
					: "";
			return {
				content: [
					{
						type: "text",
						text: `Recorded ${batch.added} ${pluralize(batch.added, "reflection")}; ${totalSuperseded} ${pluralize(totalSuperseded, "supersession")}; ${batch.duplicates} ${pluralize(batch.duplicates, "duplicate")}; ${batch.rejected + totalRejectedSup} rejected. Total this run: ${accumulated.size} reflections, ${supersessionsById.size} supersessions.${recordedIdsNote}${pinNote}`,
					},
				],
				details: {
					added: batch.added,
					acceptedIds: batch.addedIds,
					superseded: totalSuperseded,
					duplicates: batch.duplicates,
					rejected: batch.rejected + totalRejectedSup,
					total: accumulated.size,
				},
			};
		},
	};
}

function formatReflectionLine(reflection: Reflection, recallCounts?: ReadonlyMap<string, number>): string {
	const count = recallCounts?.get(reflection.id) ?? 0;
	const recallTag = count > 0 ? ` [recalls: ${count}]` : "";
	return `${reflectionToSummaryLine(reflection)}${recallTag}`;
}

function buildReflectorUserPrompt(options: {
	reflections: readonly Reflection[];
	allActiveReflectionIds?: ReadonlySet<string>;
	observations: readonly Observation[];
	coverageById: ReadonlyMap<string, ReflectionCoverageTier>;
	maxObservationDrops: number;
	workingContext?: FoldedWorkingContext;
	recallCounts?: ReadonlyMap<string, number>;
	workingContextLimits?: Readonly<Record<BlockName, number>>;
}): string {
	const {
		reflections,
		allActiveReflectionIds,
		observations,
		coverageById,
		maxObservationDrops,
		workingContext,
		recallCounts,
		workingContextLimits,
	} = options;
	const reflectionLines = joinOrEmpty(reflections.map((r) => formatReflectionLine(r, recallCounts)));
	const observationLines = joinOrEmpty(
		observations.map((observation) =>
			observationToReflectorLine(observation, coverageTierForObservation(observation, coverageById)),
		),
	);
	const activeReflectionIds = allActiveReflectionIds ?? new Set(reflections.map((reflection) => reflection.id));
	const workingContextBlock = workingContext
		? `\n\nCURRENT WORKING CONTEXT:\n${formatWorkingContextSection(workingContext, workingContextLimits, activeReflectionIds)}`
		: "";
	const pruning =
		maxObservationDrops > 0
			? `\nThe active observation pool is over target. Maximum drops allowed this run: ${maxObservationDrops}. Propose safe drops alongside new reflections.`
			: "";
	const curation = workingContext
		? ' Set pin ("project", "user", or "task") on reflections that should stay pinned in the system prompt, or use pinReflections / unpinReflectionIds for existing reflections.'
		: "";
	return `CURRENT REFLECTIONS:\n${reflectionLines}\n\nCURRENT OBSERVATIONS:\n${observationLines}${workingContextBlock}\n\nCrystallize any missing durable facts or patterns into new reflections. If nothing is stable enough, do not call the tool.${curation}${pruning}`;
}

function classifyReflectorReason(acceptedCount: number, toolCallCount: number): string {
	if (acceptedCount > 0) return "accepted_nonempty";
	return toolCallCount === 0 ? "no_tool_call" : "all_filtered";
}

function completedReflectorResult(
	reflections: Reflection[],
	supersessions: ReflectionSupersession[],
	proposedObservationDrops: ReadonlySet<string>,
	allowPruning: boolean,
	workingContextEdits: WorkingContextEdit[],
): ReflectorResult | undefined {
	if (reflections.length === 0 && supersessions.length === 0 && workingContextEdits.length === 0) return undefined;
	const result: ReflectorResult = { reflections, supersessions };
	if (allowPruning && reflections.length > 0 && proposedObservationDrops.size > 0) {
		result.proposedObservationDropIds = [...proposedObservationDrops];
	}
	if (workingContextEdits.length > 0) {
		result.workingContextEdits = workingContextEdits;
	}
	return result;
}

export async function runReflector(args: RunReflectorArgs): Promise<ReflectorResult | undefined> {
	const {
		reflections,
		allActiveReflections,
		observations,
		maxObservationDrops = 0,
		workingContext,
		recallCounts,
		workingContextLimits,
	} = args;
	if (observations.length === 0) return undefined;

	const fullActiveReflections = allActiveReflections ?? reflections;
	const fullActiveReflectionIds = new Set(fullActiveReflections.map((reflection) => reflection.id));
	const coverageById = reflectionCoverageMap(observations, reflections);
	agentLog("reflector.agent_start", {
		activeObservationCount: observations.length,
		reflectionCount: reflections.length,
		hasWorkingContext: Boolean(workingContext),
		coverageSummaryByRelevance: summarizeCoverageByRelevance(observations, coverageById),
	});

	const accumulated = new Map<string, Reflection>();
	const supersessionsById = new Map<string, ReflectionSupersession>();
	const observationsById = new Map(observations.map((observation) => [observation.id, observation]));
	const proposedObservationDrops = new Set<string>();
	const requestedPins: ReflectionPinRequest[] = [];
	const unpinReflectionIds = new Set<string>();
	const stats: ReflectorRunStats = {
		toolCallCount: 0,
		rawProposedReflectionCount: 0,
		acceptedReflectionCount: 0,
		duplicateReflectionCount: 0,
		rejectedReflectionCount: 0,
		acceptedSupersessionCount: 0,
		rejectedSupersessionCount: 0,
	};
	const recordTool = buildRecordReflectionsTool({
		allowedObservationIds: observations.map((observation) => observation.id),
		existingReflectionIds: new Set(reflections.map((reflection) => reflection.id)),
		accumulated,
		supersessionsById,
		observationsById,
		proposedObservationDrops,
		requestedPins,
		unpinReflectionIds,
		stats,
	});
	const tools: AgentTool[] = [recordTool as unknown as AgentTool];

	let systemPrompt = REFLECTOR_SYSTEM;
	if (maxObservationDrops > 0) systemPrompt += REFLECTOR_PRUNING_SYSTEM;
	if (workingContext) systemPrompt += REFLECTOR_CURATION_SYSTEM;

	const { streamError } = await runWorkerLoop({
		agentName: "reflector",
		systemPrompt,
		userText: buildReflectorUserPrompt({
			reflections,
			allActiveReflectionIds: fullActiveReflectionIds,
			observations,
			coverageById,
			maxObservationDrops,
			workingContext,
			recallCounts,
			workingContextLimits,
		}),
		tools,
		args,
	});
	const acceptedReflections = Array.from(accumulated.values());
	const acceptedSupersessions = Array.from(supersessionsById.values());
	const survivingReflections = reflections.filter((reflection) => !supersessionsById.has(reflection.id));
	const survivingFullActiveReflections = fullActiveReflections.filter(
		(reflection) => !supersessionsById.has(reflection.id),
	);
	const activeReflectionsById = new Map<string, Reflection>(
		[...survivingFullActiveReflections, ...acceptedReflections].map((reflection) => [reflection.id, reflection]),
	);
	const allowPinEdits =
		Boolean(workingContext) && (!streamError || acceptedReflections.length > 0 || acceptedSupersessions.length > 0);
	const acceptedWorkingContextEdits =
		allowPinEdits && workingContext
			? compileReflectionPinEdits({
					workingContext,
					activeReflectionsById,
					supersessions: acceptedSupersessions,
					requestedPins,
					unpinReflectionIds,
					recallCounts,
					limits: workingContextLimits,
					timestamp: (args.timestamp ?? nowTimestamp)(),
				})
			: [];
	const totalAccepted = acceptedReflections.length + acceptedSupersessions.length + acceptedWorkingContextEdits.length;
	if (totalAccepted === 0 && streamError) {
		throw new ReflectorStreamError(streamError.stopReason, streamError.errorMessage);
	}
	const afterCoverageById = reflectionCoverageMap(observations, [...survivingReflections, ...acceptedReflections]);
	agentLog("reflector.result", {
		reason: classifyReflectorReason(totalAccepted, stats.toolCallCount),
		...stats,
		workingContextEdits: acceptedWorkingContextEdits.length,
		acceptedSupportIdCounts: summarizeSupportIdCounts(acceptedReflections),
		coverageTransitionsByRelevance: summarizeCoverageTransitionsByRelevance(
			observations,
			coverageById,
			afterCoverageById,
		),
	});
	// A partial stream can preserve valid reflections. Keep observations when
	// the worker did not finish reviewing the batch and its supersessions.
	return completedReflectorResult(
		acceptedReflections,
		acceptedSupersessions,
		proposedObservationDrops,
		maxObservationDrops > 0 && !streamError,
		acceptedWorkingContextEdits,
	);
}
