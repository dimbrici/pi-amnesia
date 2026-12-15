import {
	allocateLineId,
	type BlockName,
	isBlockName,
	isWorkingContextLineId,
	normalizeWorkingContextContent,
	normalizeWorkingContextReason,
	type WorkingContextEdit,
} from "./types.js";

export type RawWorkingContextEditInput = {
	action?: unknown;
	block?: unknown;
	content?: unknown;
	lineId?: unknown;
	sourceReflectionId?: unknown;
	reason?: unknown;
};

export type ParsedWorkingContextEdit = { ok: true; edit: WorkingContextEdit } | { ok: false; reason: string };

function readOptionalTrimmedString(value: unknown): string | undefined {
	return typeof value === "string" ? value.trim() : undefined;
}

function readOptionalSourceReflectionId(value: unknown, activeReflectionIds?: ReadonlySet<string>): string | undefined {
	if (!activeReflectionIds || typeof value !== "string") return undefined;
	const trimmed = value.trim();
	return activeReflectionIds.has(trimmed) ? trimmed : undefined;
}

function parseRetireInput(
	input: RawWorkingContextEditInput,
	block: BlockName,
	timestamp: string,
): ParsedWorkingContextEdit {
	const lineId = readOptionalTrimmedString(input.lineId);
	if (!isWorkingContextLineId(lineId)) {
		return { ok: false, reason: "retire requires an 8-hex lineId" };
	}
	const reason = normalizeWorkingContextReason(typeof input.reason === "string" ? input.reason : undefined);
	return { ok: true, edit: { kind: "retire", block, lineId, timestamp, ...(reason ? { reason } : {}) } };
}

function parseWriteInput(options: {
	action: "add" | "update";
	input: RawWorkingContextEditInput;
	block: BlockName;
	timestamp: string;
	existingLineIds: ReadonlySet<string>;
	activeReflectionIds?: ReadonlySet<string>;
}): ParsedWorkingContextEdit {
	const { action, input, block, timestamp, existingLineIds, activeReflectionIds } = options;
	const rawContent = typeof input.content === "string" ? input.content : undefined;
	const content = rawContent ? normalizeWorkingContextContent(rawContent) : undefined;
	if (!content) {
		return {
			ok: false,
			reason: `${action} requires non-empty single-line content without control characters or section XML tags`,
		};
	}
	const lineId =
		action === "add" ? allocateLineId(block, content, existingLineIds) : readOptionalTrimmedString(input.lineId);
	if (!isWorkingContextLineId(lineId)) {
		return { ok: false, reason: "update requires an 8-hex lineId" };
	}
	const sourceReflectionId = readOptionalSourceReflectionId(input.sourceReflectionId, activeReflectionIds);
	const reason = normalizeWorkingContextReason(typeof input.reason === "string" ? input.reason : undefined);
	return {
		ok: true,
		edit: {
			kind: action,
			block,
			lineId,
			content,
			timestamp,
			...(sourceReflectionId ? { sourceReflectionId } : {}),
			...(reason ? { reason } : {}),
		},
	};
}

/**
 * Shared runtime boundary parser for both the main-model `working_context` tool
 * and the background curator's `edit_working_context` tool.
 */
export function parseWorkingContextEditInput(options: {
	input: RawWorkingContextEditInput;
	timestamp: string;
	existingLineIdsForBlock: (block: BlockName) => ReadonlySet<string>;
	activeReflectionIds?: ReadonlySet<string>;
}): ParsedWorkingContextEdit {
	const { input, timestamp, existingLineIdsForBlock, activeReflectionIds } = options;
	if (!isBlockName(input.block)) {
		return { ok: false, reason: `unknown block "${String(input.block)}"` };
	}
	if (input.action === "retire") {
		return parseRetireInput(input, input.block, timestamp);
	}
	if (input.action === "add" || input.action === "update") {
		return parseWriteInput({
			action: input.action,
			input,
			block: input.block,
			timestamp,
			existingLineIds: existingLineIdsForBlock(input.block),
			activeReflectionIds,
		});
	}
	return { ok: false, reason: `unknown action "${String(input.action)}"` };
}
