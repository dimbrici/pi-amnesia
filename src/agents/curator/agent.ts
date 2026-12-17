import type { AgentTool } from "@earendil-works/pi-agent-core";
import { type Static, Type } from "typebox";
import { nowTimestamp } from "../../serialize.js";
import { type Reflection, reflectionToSummaryLine } from "../../session-ledger/index.js";
import {
	applyWorkingContextEdits,
	BLOCK_LIMITS_TOKENS,
	type BlockName,
	blockTokenCount,
	CURATOR_MANAGED_BLOCKS,
	type FoldedWorkingContext,
	formatWorkingContextForPrompt,
	hasCuratorEditableLines,
	isCuratorManagedBlock,
	parseWorkingContextEditInput,
	type WorkingContextEdit,
} from "../../working-context/index.js";
import { agentLog } from "../log.js";
import { joinOrEmpty, pluralize, runWorkerLoop, type WorkerRunBaseArgs, WorkerStreamError } from "../worker-loop.js";
import { CURATOR_SYSTEM } from "./prompts.js";

export class CuratorStreamError extends WorkerStreamError {
	constructor(stopReason: string, errorMessage?: string) {
		super("curator", stopReason, errorMessage);
		this.name = "CuratorStreamError";
	}
}

export interface RunCuratorArgs extends WorkerRunBaseArgs {
	workingContext: FoldedWorkingContext;
	/** Active, post-supersession reflections only — never raw turns or superseded reflections (D-52). */
	activeReflections: readonly Reflection[];
	/** How many times each reflection id was retrieved via `recall` (D-29). */
	recallCounts?: ReadonlyMap<string, number>;
	limits?: Readonly<Record<BlockName, number>>;
	timestamp?: () => string;
}

const CuratorEditItemSchema = Type.Object({
	action: Type.Union([Type.Literal("add"), Type.Literal("update"), Type.Literal("retire")]),
	block: Type.Union([Type.Literal("project"), Type.Literal("user"), Type.Literal("task")]),
	content: Type.Optional(Type.String({ minLength: 1 })),
	lineId: Type.Optional(Type.String({ minLength: 1 })),
	sourceReflectionId: Type.Optional(Type.String({ minLength: 1 })),
	reason: Type.Optional(Type.String({ minLength: 1 })),
});

const EditWorkingContextSchema = Type.Object({
	edits: Type.Array(CuratorEditItemSchema, { minItems: 1 }),
});

type EditWorkingContextArgs = Static<typeof EditWorkingContextSchema>;

type CuratorRunStats = {
	toolCallCount: number;
	requestedEdits: number;
	acceptedEdits: number;
	rejectedEdits: number;
};

function formatReflectionWithRecall(reflection: Reflection, recallCounts?: ReadonlyMap<string, number>): string {
	const count = recallCounts?.get(reflection.id) ?? 0;
	const recallTag = count > 0 ? ` [recalls: ${count}]` : "";
	return `${reflectionToSummaryLine(reflection)}${recallTag}`;
}

export function buildCuratorUserPrompt(options: {
	workingContext: FoldedWorkingContext;
	activeReflections: readonly Reflection[];
	recallCounts?: ReadonlyMap<string, number>;
	limits?: Readonly<Record<BlockName, number>>;
}): string {
	const limits = options.limits ?? BLOCK_LIMITS_TOKENS;
	const activeReflectionIds = new Set(options.activeReflections.map((reflection) => reflection.id));
	const blocksText = formatWorkingContextForPrompt(options.workingContext, {
		limits,
		blocks: CURATOR_MANAGED_BLOCKS,
		activeReflectionIds,
	});
	const reflectionsText = joinOrEmpty(
		options.activeReflections.map((reflection) => formatReflectionWithRecall(reflection, options.recallCounts)),
	);
	return `CURRENT WORKING CONTEXT:\n${blocksText}\n\nACTIVE REFLECTIONS:\n${reflectionsText}\n\nCall edit_working_context only if a block should be updated, or respond briefly with no tool calls when no change is needed.`;
}

function formatBlockUsageSummary(state: FoldedWorkingContext, limits: Readonly<Record<BlockName, number>>): string {
	return CURATOR_MANAGED_BLOCKS.map(
		(block) => `${block}: ~${blockTokenCount(state.blocks[block])}/${limits[block]}`,
	).join(", ");
}

function formatCuratorToolReply(options: {
	acceptedCount: number;
	rejections: readonly string[];
	state: FoldedWorkingContext;
	limits: Readonly<Record<BlockName, number>>;
}): string {
	const { acceptedCount, rejections, state, limits } = options;
	const lines = [
		`Accepted ${acceptedCount} ${pluralize(acceptedCount, "edit")}; rejected ${rejections.length}.`,
		`Usage: ${formatBlockUsageSummary(state, limits)} tokens.`,
	];
	for (const reason of rejections) lines.push(`Rejected: ${reason}`);
	return lines.join("\n");
}

function existingIdsByBlock(state: FoldedWorkingContext): Record<BlockName, Set<string>> {
	return {
		project: new Set(state.blocks.project.map((line) => line.lineId)),
		user: new Set(state.blocks.user.map((line) => line.lineId)),
		task: new Set(state.blocks.task.map((line) => line.lineId)),
		notes: new Set(state.blocks.notes.map((line) => line.lineId)),
	};
}

function parseCuratorBatch(options: {
	rawEdits: unknown;
	state: FoldedWorkingContext;
	timestamp: string;
	activeReflectionIds: ReadonlySet<string>;
}): { candidateEdits: WorkingContextEdit[]; rejections: string[]; requestedCount: number } {
	const { rawEdits, state, timestamp, activeReflectionIds } = options;
	if (!Array.isArray(rawEdits) || rawEdits.length === 0) {
		return { candidateEdits: [], rejections: ["edits must be a non-empty array"], requestedCount: 0 };
	}
	const knownIds = existingIdsByBlock(state);
	const candidateEdits: WorkingContextEdit[] = [];
	const rejections: string[] = [];

	for (const item of rawEdits) {
		const input = item && typeof item === "object" ? (item as Record<string, unknown>) : {};
		const parsed = parseWorkingContextEditInput({
			input,
			timestamp,
			existingLineIdsForBlock: (block) => knownIds[block],
			activeReflectionIds,
		});
		if (!parsed.ok) {
			rejections.push(parsed.reason);
			continue;
		}
		if (
			parsed.edit.kind === "add" &&
			isCuratorManagedBlock(parsed.edit.block) &&
			activeReflectionIds.size > 0 &&
			!parsed.edit.sourceReflectionId
		) {
			rejections.push("add requires a valid active sourceReflectionId");
			continue;
		}
		if (parsed.edit.kind === "add") knownIds[parsed.edit.block].add(parsed.edit.lineId);
		candidateEdits.push(parsed.edit);
	}
	return { candidateEdits, rejections, requestedCount: rawEdits.length };
}

function buildCuratorTool(options: {
	initialState: FoldedWorkingContext;
	activeReflectionIds: ReadonlySet<string>;
	limits: Readonly<Record<BlockName, number>>;
	timestamp: () => string;
	acceptedEdits: WorkingContextEdit[];
	stats: CuratorRunStats;
}): AgentTool<typeof EditWorkingContextSchema> {
	const { activeReflectionIds, limits, timestamp: getTimestamp, acceptedEdits, stats } = options;
	let currentState = options.initialState;

	return {
		name: "edit_working_context",
		label: "Edit working context",
		description: "Add, update, or retire lines in the project, user, or task working-context blocks.",
		parameters: EditWorkingContextSchema,
		execute: async (_id, params: EditWorkingContextArgs) => {
			stats.toolCallCount++;
			const batch = parseCuratorBatch({
				rawEdits: params?.edits,
				state: currentState,
				timestamp: getTimestamp(),
				activeReflectionIds,
			});
			stats.requestedEdits += batch.requestedCount;

			const outcome = applyWorkingContextEdits({
				state: currentState,
				edits: batch.candidateEdits,
				author: "curator",
				limits,
			});
			currentState = outcome.state;
			for (const edit of outcome.accepted) acceptedEdits.push(edit);
			for (const rejected of outcome.rejected) batch.rejections.push(rejected.reason);

			stats.acceptedEdits += outcome.accepted.length;
			stats.rejectedEdits += batch.rejections.length;

			agentLog("curator.tool_call", {
				toolCallCount: stats.toolCallCount,
				requestedEdits: batch.requestedCount,
				acceptedEdits: outcome.accepted.length,
				rejectedEdits: batch.rejections.length,
				totalAccepted: acceptedEdits.length,
			});

			return {
				content: [
					{
						type: "text",
						text: formatCuratorToolReply({
							acceptedCount: outcome.accepted.length,
							rejections: batch.rejections,
							state: currentState,
							limits,
						}),
					},
				],
				details: {
					accepted: outcome.accepted.length,
					rejected: batch.rejections.length,
					totalAccepted: acceptedEdits.length,
				},
			};
		},
	};
}

function logCuratorStart(
	workingContext: FoldedWorkingContext,
	activeReflections: readonly Reflection[],
	recallCounts?: ReadonlyMap<string, number>,
): void {
	agentLog("curator.agent_start", {
		activeReflectionCount: activeReflections.length,
		recalledReflectionCount: recallCounts?.size ?? 0,
		blockLineCounts: {
			project: workingContext.blocks.project.length,
			user: workingContext.blocks.user.length,
			task: workingContext.blocks.task.length,
		},
	});
}

export async function runCurator(args: RunCuratorArgs): Promise<WorkingContextEdit[] | undefined> {
	const { workingContext, activeReflections, recallCounts } = args;
	if (activeReflections.length === 0 && !hasCuratorEditableLines(workingContext)) {
		return undefined;
	}

	const limits = args.limits ?? BLOCK_LIMITS_TOKENS;
	const timestamp = args.timestamp ?? nowTimestamp;
	const acceptedEdits: WorkingContextEdit[] = [];
	const stats: CuratorRunStats = {
		toolCallCount: 0,
		requestedEdits: 0,
		acceptedEdits: 0,
		rejectedEdits: 0,
	};

	logCuratorStart(workingContext, activeReflections, recallCounts);

	const tool = buildCuratorTool({
		initialState: workingContext,
		activeReflectionIds: new Set(activeReflections.map((reflection) => reflection.id)),
		limits,
		timestamp,
		acceptedEdits,
		stats,
	});

	const { streamError } = await runWorkerLoop({
		agentName: "curator",
		systemPrompt: CURATOR_SYSTEM,
		userText: buildCuratorUserPrompt({ workingContext, activeReflections, recallCounts, limits }),
		tool: tool as unknown as AgentTool,
		args,
	});

	if (acceptedEdits.length === 0 && streamError) {
		throw new CuratorStreamError(streamError.stopReason, streamError.errorMessage);
	}

	agentLog("curator.result", { ...stats, resultCount: acceptedEdits.length });
	return acceptedEdits.length > 0 ? acceptedEdits : undefined;
}
