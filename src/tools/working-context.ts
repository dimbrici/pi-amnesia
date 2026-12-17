import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import { nowTimestamp } from "../serialize.js";
import type { Entry } from "../session-ledger/types.js";
import {
	AMNESIA_WORKING_CONTEXT_UPDATED,
	applyWorkingContextEdits,
	BLOCK_LIMITS_TOKENS,
	type BlockName,
	blockTokenCount,
	foldWorkingContext,
	formatWorkingContextForPrompt,
	parseWorkingContextEditInput,
} from "../working-context/index.js";

export const WORKING_CONTEXT_TOOL_NAME = "working_context";

const BlockSchema = Type.Union([
	Type.Literal("project"),
	Type.Literal("user"),
	Type.Literal("task"),
	Type.Literal("notes"),
]);

const WorkingContextToolSchema = Type.Object({
	action: Type.Union([Type.Literal("add"), Type.Literal("update"), Type.Literal("retire")], {
		description: "Operation to perform on the target working-context block.",
	}),
	block: BlockSchema,
	content: Type.Optional(
		Type.String({
			minLength: 1,
			description: "Single-line text for add or update.",
		}),
	),
	lineId: Type.Optional(
		Type.String({
			minLength: 1,
			description: "8-hex line id from the block (required for update and retire).",
		}),
	),
	reason: Type.Optional(
		Type.String({
			minLength: 1,
			description: "Optional brief reason; helps the background reflector respect retirements and overrides.",
		}),
	),
});

type WorkingContextToolParams = Static<typeof WorkingContextToolSchema>;

export type WorkingContextToolDetails = {
	status: "ok" | "rejected";
	action: WorkingContextToolParams["action"];
	block: BlockName;
	lineId?: string;
	usedTokens?: number;
	limitTokens?: number;
	reason?: string;
};

function rejectedResult(
	params: WorkingContextToolParams,
	reason: string,
	stateSummary?: string,
): { content: [{ type: "text"; text: string }]; details: WorkingContextToolDetails } {
	const text = stateSummary
		? `Working context ${params.action} rejected: ${reason}\n\n${stateSummary}`
		: `Working context ${params.action} rejected: ${reason}`;
	return {
		content: [{ type: "text", text }],
		details: { status: "rejected", action: params.action, block: params.block, reason },
	};
}

export function createWorkingContextTool(pi: ExtensionAPI) {
	return defineTool({
		name: WORKING_CONTEXT_TOOL_NAME,
		label: "Working context",
		description:
			"Edit working-context blocks that stay visible in your system prompt across turns and compactions. " +
			"Blocks: `project` (project-specific context), `user` (user-specific context), `task` (current task state), " +
			"and `notes` (your own free-use working memory, never edited by the background reflector). " +
			"Your edits take precedence over the background reflector.",
		parameters: WorkingContextToolSchema,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const entries = ctx.sessionManager.getBranch() as Entry[];
			const current = foldWorkingContext(entries);
			const built = parseWorkingContextEditInput({
				input: params,
				timestamp: nowTimestamp(),
				existingLineIdsForBlock: (block) => new Set(current.blocks[block].map((line) => line.lineId)),
			});
			if (!built.ok) return rejectedResult(params, built.reason);

			const outcome = applyWorkingContextEdits({ state: current, edits: [built.edit], author: "model" });
			if (outcome.accepted.length === 0) {
				const reason = outcome.rejected[0]?.reason ?? "edit rejected";
				return rejectedResult(params, reason, formatWorkingContextForPrompt(current, { maxHistory: 0 }));
			}

			pi.appendEntry(AMNESIA_WORKING_CONTEXT_UPDATED, { author: "model", edits: outcome.accepted });

			const usedTokens = blockTokenCount(outcome.state.blocks[built.edit.block]);
			const limitTokens = BLOCK_LIMITS_TOKENS[built.edit.block];
			const lineId = built.edit.lineId;
			return {
				content: [
					{
						type: "text" as const,
						text: `Working context ${built.edit.block}: ${built.edit.kind} [${lineId}] (~${usedTokens} / ${limitTokens} tokens).`,
					},
				],
				details: {
					status: "ok" as const,
					action: built.edit.kind,
					block: built.edit.block,
					lineId,
					usedTokens,
					limitTokens,
				},
			};
		},
	});
}

export function registerWorkingContextTool(pi: ExtensionAPI): void {
	pi.registerTool(createWorkingContextTool(pi));
}
