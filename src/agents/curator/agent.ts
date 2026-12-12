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
	isBlockName,
	isWorkingContextLineId,
	lineIdForContent,
	normalizeWorkingContextContent,
	normalizeWorkingContextReason,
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

type CuratorEditItem = Static<typeof CuratorEditItemSchema>;
type EditWorkingContextArgs = Static<typeof EditWorkingContextSchema>;

type CuratorRunStats = {
	toolCallCount: number;
	requestedEdits: number;
	acceptedEdits: number;
	rejectedEdits: number;
};

type ParsedCuratorEdit = { ok: true; edit: WorkingContextEdit } | { ok: false; reason: string };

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
	const blocksText = formatWorkingContextForPrompt(options.workingContext, {
		limits,
		blocks: CURATOR_MANAGED_BLOCKS,
	});
	const reflectionsText = joinOrEmpty(
		options.activeReflections.map((reflection) => formatReflectionWithRecall(reflection, options.recallCounts)),
	);
	return `CURRENT WORKING CONTEXT:\n${blocksText}\n\nACTIVE REFLECTIONS:\n${reflectionsText}\n\nCall edit_working_context only if a block should be updated, or respond briefly with no tool calls when no change is needed.`;
}

function resolveOptionalSourceId(
	sourceReflectionId: string | undefined,
	activeReflectionIds: ReadonlySet<string>,
): string | undefined {
	if (!sourceReflectionId) return undefined;
	return activeReflectionIds.has(sourceReflectionId) ? sourceReflectionId : undefined;
}

function parseCuratorRetireEdit(item: CuratorEditItem, block: BlockName, timestamp: string): ParsedCuratorEdit {
	const lineId = item.lineId?.trim();
	if (!isWorkingContextLineId(lineId)) {
		return { ok: false, reason: "retire requires an 8-hex lineId" };
	}
	const reason = normalizeWorkingContextReason(item.reason);
	return { ok: true, edit: { kind: "retire", block, lineId, timestamp, ...(reason ? { reason } : {}) } };
}

function parseCuratorWriteEdit(
	item: CuratorEditItem,
	block: BlockName,
	timestamp: string,
	activeReflectionIds: ReadonlySet<string>,
): ParsedCuratorEdit {
	const content = item.content ? normalizeWorkingContextContent(item.content) : undefined;
	if (!content) return { ok: false, reason: `${item.action} requires non-empty single-line content` };
	const lineId = item.action === "add" ? lineIdForContent(block, content) : item.lineId?.trim();
	if (!isWorkingContextLineId(lineId)) {
		return { ok: false, reason: "update requires an 8-hex lineId" };
	}
	const sourceReflectionId = resolveOptionalSourceId(item.sourceReflectionId, activeReflectionIds);
	const reason = normalizeWorkingContextReason(item.reason);
	return {
		ok: true,
		edit: {
			kind: item.action === "add" ? "add" : "update",
			block,
			lineId,
			content,
			timestamp,
			...(sourceReflectionId ? { sourceReflectionId } : {}),
			...(reason ? { reason } : {}),
		},
	};
}

function parseCuratorEditItem(
	item: CuratorEditItem,
	timestamp: string,
	activeReflectionIds: ReadonlySet<string>,
): ParsedCuratorEdit {
	if (!isBlockName(item.block)) {
		return { ok: false, reason: `unknown block "${String(item.block)}"` };
	}
	if (item.action === "retire") return parseCuratorRetireEdit(item, item.block, timestamp);
	return parseCuratorWriteEdit(item, item.block, timestamp, activeReflectionIds);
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
			stats.requestedEdits += params.edits.length;
			const timestamp = getTimestamp();
			const candidateEdits: WorkingContextEdit[] = [];
			const rejections: string[] = [];

			for (const item of params.edits) {
				const parsed = parseCuratorEditItem(item, timestamp, activeReflectionIds);
				if (!parsed.ok) {
					rejections.push(parsed.reason);
					continue;
				}
				candidateEdits.push(parsed.edit);
			}

			const outcome = applyWorkingContextEdits({
				state: currentState,
				edits: candidateEdits,
				author: "curator",
				limits,
			});
			currentState = outcome.state;
			for (const edit of outcome.accepted) acceptedEdits.push(edit);
			for (const rejected of outcome.rejected) rejections.push(rejected.reason);

			stats.acceptedEdits += outcome.accepted.length;
			stats.rejectedEdits += rejections.length;

			agentLog("curator.tool_call", {
				toolCallCount: stats.toolCallCount,
				requestedEdits: params.edits.length,
				acceptedEdits: outcome.accepted.length,
				rejectedEdits: rejections.length,
				totalAccepted: acceptedEdits.length,
			});

			return {
				content: [
					{
						type: "text",
						text: formatCuratorToolReply({
							acceptedCount: outcome.accepted.length,
							rejections,
							state: currentState,
							limits,
						}),
					},
				],
				details: {
					accepted: outcome.accepted.length,
					rejected: rejections.length,
					totalAccepted: acceptedEdits.length,
				},
			};
		},
	};
}

function hasCuratorManagedLines(workingContext: FoldedWorkingContext): boolean {
	return CURATOR_MANAGED_BLOCKS.some((block) => workingContext.blocks[block].length > 0);
}

export async function runCurator(args: RunCuratorArgs): Promise<WorkingContextEdit[] | undefined> {
	const { workingContext, activeReflections, recallCounts } = args;
	if (activeReflections.length === 0 && !hasCuratorManagedLines(workingContext)) {
		return undefined;
	}

	const limits = args.limits ?? BLOCK_LIMITS_TOKENS;
	const timestamp = args.timestamp ?? nowTimestamp;
	const activeReflectionIds = new Set(activeReflections.map((reflection) => reflection.id));
	const acceptedEdits: WorkingContextEdit[] = [];
	const stats: CuratorRunStats = {
		toolCallCount: 0,
		requestedEdits: 0,
		acceptedEdits: 0,
		rejectedEdits: 0,
	};

	agentLog("curator.agent_start", {
		activeReflectionCount: activeReflections.length,
		recalledReflectionCount: recallCounts?.size ?? 0,
		blockLineCounts: {
			project: workingContext.blocks.project.length,
			user: workingContext.blocks.user.length,
			task: workingContext.blocks.task.length,
		},
	});

	const tool = buildCuratorTool({
		initialState: workingContext,
		activeReflectionIds,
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

	agentLog("curator.result", {
		...stats,
		resultCount: acceptedEdits.length,
	});
	return acceptedEdits.length > 0 ? acceptedEdits : undefined;
}
