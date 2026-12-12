import { hashId } from "../ids.js";
import { truncateRecordContent } from "../serialize.js";
import { type Entry, isMemoryId, isNonEmptyString } from "../session-ledger/types.js";

export const AMNESIA_WORKING_CONTEXT_UPDATED = "amnesia.working_context.updated";

export const WORKING_CONTEXT_BLOCKS = ["project", "user", "task", "notes"] as const;
export type BlockName = (typeof WORKING_CONTEXT_BLOCKS)[number];

/** Blocks the background curator may edit; `notes` is reserved for the main model's free use. */
export const CURATOR_MANAGED_BLOCKS = ["project", "user", "task"] as const;
export type CuratorManagedBlockName = (typeof CURATOR_MANAGED_BLOCKS)[number];

export const WORKING_CONTEXT_AUTHORS = ["curator", "model"] as const;
export type WorkingContextAuthor = (typeof WORKING_CONTEXT_AUTHORS)[number];

export const WORKING_CONTEXT_LINE_ID_PATTERN = /^[a-f0-9]{8}$/;

/** Per-block token budgets in stable-first order (D-17, D-27). */
export const BLOCK_LIMITS_TOKENS: Readonly<Record<BlockName, number>> = {
	project: 500,
	user: 300,
	task: 500,
	notes: 500,
};

/** Pi 1.8 system-prompt section names matching `/^[a-z][a-z0-9_-]*$/` (D-51). */
export const BLOCK_SECTION_NAMES: Readonly<Record<BlockName, string>> = {
	project: "amnesia_project",
	user: "amnesia_user",
	task: "amnesia_task",
	notes: "amnesia_notes",
};

/** Short destination descriptions without prescriptive rules (D-17). */
export const BLOCK_DESCRIPTIONS: Readonly<Record<BlockName, string>> = {
	project: "Project-specific context learned in this session.",
	user: "User-specific context.",
	task: "Current task state.",
	notes: "Free-use working memory for your own notes across turns and compactions.",
};

export type WorkingContextAddEdit = {
	kind: "add";
	block: BlockName;
	lineId: string;
	content: string;
	timestamp: string;
	sourceReflectionId?: string;
	reason?: string;
};

export type WorkingContextUpdateEdit = {
	kind: "update";
	block: BlockName;
	lineId: string;
	content: string;
	timestamp: string;
	sourceReflectionId?: string;
	reason?: string;
};

export type WorkingContextRetireEdit = {
	kind: "retire";
	block: BlockName;
	lineId: string;
	timestamp: string;
	reason?: string;
};

export type WorkingContextEdit = WorkingContextAddEdit | WorkingContextUpdateEdit | WorkingContextRetireEdit;

export type WorkingContextUpdatedEntryData = {
	author: WorkingContextAuthor;
	edits: WorkingContextEdit[];
	coversUpToId?: string;
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object";
}

function isSingleLineNonEmpty(value: unknown): value is string {
	return isNonEmptyString(value) && !/\r|\n/.test(value);
}

function isOptionalSingleLine(value: unknown): boolean {
	return value === undefined || isSingleLineNonEmpty(value);
}

function isOptionalMemoryId(value: unknown): boolean {
	return value === undefined || isMemoryId(value);
}

export function isBlockName(value: unknown): value is BlockName {
	return typeof value === "string" && (WORKING_CONTEXT_BLOCKS as readonly string[]).includes(value);
}

export function isWorkingContextAuthor(value: unknown): value is WorkingContextAuthor {
	return typeof value === "string" && (WORKING_CONTEXT_AUTHORS as readonly string[]).includes(value);
}

export function isWorkingContextLineId(value: unknown): value is string {
	return typeof value === "string" && WORKING_CONTEXT_LINE_ID_PATTERN.test(value);
}

export function normalizeWorkingContextContent(content: string): string | undefined {
	const trimmed = truncateRecordContent(content.trim());
	if (!trimmed || /\r|\n/.test(trimmed)) return undefined;
	return trimmed;
}

export function normalizeWorkingContextReason(reason: string | undefined): string | undefined {
	if (!reason) return undefined;
	return normalizeWorkingContextContent(reason);
}

export function lineIdForContent(block: BlockName, content: string): string {
	return hashId(`${block}:${content.trim()}`).slice(0, 8);
}

function isCommonEditFields(value: Record<string, unknown>): boolean {
	return (
		isBlockName(value.block) &&
		isWorkingContextLineId(value.lineId) &&
		isSingleLineNonEmpty(value.timestamp) &&
		isOptionalSingleLine(value.reason)
	);
}

export function isWorkingContextEdit(value: unknown): value is WorkingContextEdit {
	if (!isPlainRecord(value) || !isCommonEditFields(value)) return false;
	if (value.kind === "retire") return true;
	if (value.kind === "add" || value.kind === "update") {
		return isSingleLineNonEmpty(value.content) && isOptionalMemoryId(value.sourceReflectionId);
	}
	return false;
}

export function isWorkingContextUpdatedData(value: unknown): value is WorkingContextUpdatedEntryData {
	if (!isPlainRecord(value)) return false;
	return (
		isWorkingContextAuthor(value.author) &&
		Array.isArray(value.edits) &&
		value.edits.length > 0 &&
		value.edits.every(isWorkingContextEdit) &&
		(value.coversUpToId === undefined || isNonEmptyString(value.coversUpToId))
	);
}

export function isWorkingContextUpdatedEntry(entry: Entry): entry is Entry & {
	type: "custom";
	customType: typeof AMNESIA_WORKING_CONTEXT_UPDATED;
	data: WorkingContextUpdatedEntryData;
} {
	return (
		entry.type === "custom" &&
		entry.customType === AMNESIA_WORKING_CONTEXT_UPDATED &&
		isWorkingContextUpdatedData(entry.data)
	);
}

export function buildWorkingContextUpdatedData(options: {
	author: WorkingContextAuthor;
	edits: WorkingContextEdit[];
	coversUpToId?: string;
}): WorkingContextUpdatedEntryData | undefined {
	const { author, edits, coversUpToId } = options;
	if (edits.length === 0) return undefined;
	if (coversUpToId !== undefined && !isNonEmptyString(coversUpToId)) return undefined;
	return { author, edits, ...(coversUpToId ? { coversUpToId } : {}) };
}
