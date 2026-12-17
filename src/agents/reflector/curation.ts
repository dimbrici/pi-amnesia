import type { AgentTool } from "@earendil-works/pi-agent-core";
import { type Static, Type } from "typebox";
import {
	applyWorkingContextEdits,
	BLOCK_LIMITS_TOKENS,
	type BlockName,
	blockTokenCount,
	CURATOR_MANAGED_BLOCKS,
	type FoldedWorkingContext,
	formatWorkingContextForPrompt,
	isCuratorManagedBlock,
	parseWorkingContextEditInput,
	type WorkingContextEdit,
} from "../../working-context/index.js";
import { agentLog } from "../log.js";
import { pluralize } from "../worker-loop.js";

/**
 * Working-context curation prompt appended to the reflector when working context
 * is included in the pass (project, user, and task blocks; never model-only notes).
 */
export const REFLECTOR_CURATION_SYSTEM = `

Working-context curation:
- You may also call edit_working_context to keep three small system-prompt blocks current across turns and compactions: project, user, and task.
- Promote only durable, currently active facts from reflections — prioritize items recalled repeatedly ([recalls: N]) and corrections that prevent repeating mistakes. Always set sourceReflectionId to the supporting active reflection id when adding a line.
- Respect model ownership: lines marked [model] and content retired by [model] in recent history belong to the main agent and cannot be overwritten or re-added.
- Respect per-block token limits. When a block is near its limit, retire stale or least-useful lines before adding new ones; edits in one call apply sequentially.
- Retire lines in task, project, or user when they are marked [ref:... superseded] or when reflections show they are completed, superseded, or no longer relevant.
- If the current working-context blocks are already accurate, do not call edit_working_context.`;

const WorkingContextEditItemSchema = Type.Object({
	action: Type.Union([Type.Literal("add"), Type.Literal("update"), Type.Literal("retire")]),
	block: Type.Union([Type.Literal("project"), Type.Literal("user"), Type.Literal("task")]),
	content: Type.Optional(Type.String({ minLength: 1 })),
	lineId: Type.Optional(Type.String({ minLength: 1 })),
	sourceReflectionId: Type.Optional(Type.String({ minLength: 1 })),
	reason: Type.Optional(Type.String({ minLength: 1 })),
});

const EditWorkingContextSchema = Type.Object({
	edits: Type.Array(WorkingContextEditItemSchema, { minItems: 1 }),
});

type EditWorkingContextArgs = Static<typeof EditWorkingContextSchema>;

export type WorkingContextCurationStats = {
	toolCallCount: number;
	requestedEdits: number;
	acceptedEdits: number;
	rejectedEdits: number;
};

function formatBlockUsageSummary(state: FoldedWorkingContext, limits: Readonly<Record<BlockName, number>>): string {
	return CURATOR_MANAGED_BLOCKS.map(
		(block) => `${block}: ~${blockTokenCount(state.blocks[block])}/${limits[block]}`,
	).join(", ");
}

function formatCurationReply(options: {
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

function parseEditBatch(options: {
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

export function formatWorkingContextSection(
	workingContext: FoldedWorkingContext,
	limits: Readonly<Record<BlockName, number>> = BLOCK_LIMITS_TOKENS,
	activeReflectionIds?: ReadonlySet<string>,
): string {
	return formatWorkingContextForPrompt(workingContext, {
		limits,
		blocks: CURATOR_MANAGED_BLOCKS,
		activeReflectionIds,
	});
}

export function buildWorkingContextTool(options: {
	initialState: FoldedWorkingContext;
	getActiveReflectionIds: () => ReadonlySet<string>;
	limits?: Readonly<Record<BlockName, number>>;
	timestamp: () => string;
	acceptedEdits: WorkingContextEdit[];
	stats: WorkingContextCurationStats;
}): AgentTool<typeof EditWorkingContextSchema> {
	const { getActiveReflectionIds, timestamp: getTimestamp, acceptedEdits, stats } = options;
	const limits = options.limits ?? BLOCK_LIMITS_TOKENS;
	let currentState = options.initialState;

	return {
		name: "edit_working_context",
		label: "Edit working context",
		description: "Add, update, or retire lines in the project, user, or task working-context blocks.",
		parameters: EditWorkingContextSchema,
		execute: async (_id, params: EditWorkingContextArgs) => {
			stats.toolCallCount++;
			const batch = parseEditBatch({
				rawEdits: params?.edits,
				state: currentState,
				timestamp: getTimestamp(),
				activeReflectionIds: getActiveReflectionIds(),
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

			agentLog("reflector.working_context_tool_call", {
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
						text: formatCurationReply({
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
