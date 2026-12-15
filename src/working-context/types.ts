import { hashId } from "../ids.js";
import { truncateRecordContent } from "../serialize.js";
import { type Entry, isMemoryId, isNonEmptyString } from "../session-ledger/types.js";

export const AMNESIA_WORKING_CONTEXT_UPDATED = "amnesia.working_context.updated";

export const WORKING_CONTEXT_BLOCKS = ["project", "user", "task", "notes"] as const;
export type BlockName = (typeof WORKING_CONTEXT_BLOCKS)[number];

/** Blocks the background curator may edit; `notes` is reserved for the main model's free use. */
export const CURATOR_MANAGED_BLOCKS = ["project", "user", "task"] as const;

const WORKING_CONTEXT_AUTHORS = ["curator", "model"] as const;
export type WorkingContextAuthor = (typeof WORKING_CONTEXT_AUTHORS)[number];

const WORKING_CONTEXT_LINE_ID_PATTERN = /^[a-f0-9]{8}$/;

/** Cap reason strings so recent edit history cannot bloat the curator prompt. */
const MAX_WORKING_CONTEXT_REASON_CHARS = 200;

/**
 * Reject ASCII C0/DEL control characters, Unicode line/paragraph separators,
 * and BiDi override characters inside working-context lines.
 */
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional boundary rejection of C0/DEL control chars
const FORBIDDEN_CONTROL_OR_BIDI_PATTERN = /[\x00-\x1f\x7f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;

/**
 * Pi 1.8 wraps custom system-prompt sections verbatim as `<name>\n...\n</name>`.
 * Reject/neutralize XML tags matching Pi's built-in or amnesia section tags so
 * untrusted content cannot break out of a section into top-level system instructions.
 */
export const SECTION_XML_TAG_PATTERN =
	/<\/?(?:amnesia_(?:project|user|task|notes)|preamble|tools|rules|docs|addendum|project_context|project_instructions|skills|cwd|system)\b[^>]*>/gi;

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

type WorkingContextAddEdit = {
	kind: "add";
	block: BlockName;
	lineId: string;
	content: string;
	timestamp: string;
	sourceReflectionId?: string;
	reason?: string;
};

type WorkingContextUpdateEdit = {
	kind: "update";
	block: BlockName;
	lineId: string;
	content: string;
	timestamp: string;
	sourceReflectionId?: string;
	reason?: string;
};

type WorkingContextRetireEdit = {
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

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

function hasUnsafeLineChars(value: string): boolean {
	SECTION_XML_TAG_PATTERN.lastIndex = 0;
	return FORBIDDEN_CONTROL_OR_BIDI_PATTERN.test(value) || SECTION_XML_TAG_PATTERN.test(value);
}

function isSingleLineNonEmpty(value: unknown): value is string {
	return isNonEmptyString(value) && value.trim().length > 0 && !FORBIDDEN_CONTROL_OR_BIDI_PATTERN.test(value);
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

export function isCuratorManagedBlock(block: BlockName): boolean {
	return (CURATOR_MANAGED_BLOCKS as readonly string[]).includes(block);
}

function isWorkingContextAuthor(value: unknown): value is WorkingContextAuthor {
	return typeof value === "string" && (WORKING_CONTEXT_AUTHORS as readonly string[]).includes(value);
}

export function isWorkingContextLineId(value: unknown): value is string {
	return typeof value === "string" && WORKING_CONTEXT_LINE_ID_PATTERN.test(value);
}

export function normalizeWorkingContextContent(content: string): string | undefined {
	const trimmed = content.trim();
	if (!trimmed || hasUnsafeLineChars(trimmed)) return undefined;
	return truncateRecordContent(trimmed);
}

export function normalizeWorkingContextReason(reason: string | undefined): string | undefined {
	if (!reason) return undefined;
	const normalized = normalizeWorkingContextContent(reason);
	if (!normalized) return undefined;
	return normalized.length > MAX_WORKING_CONTEXT_REASON_CHARS
		? normalized.slice(0, MAX_WORKING_CONTEXT_REASON_CHARS)
		: normalized;
}

export function lineIdForContent(block: BlockName, content: string): string {
	return hashId(`${block}:${content.trim()}`).slice(0, 8);
}

export function allocateLineId(block: BlockName, content: string, existingIds: ReadonlySet<string>): string {
	const base = lineIdForContent(block, content);
	if (!existingIds.has(base)) return base;
	for (let salt = 1; salt < 1000; salt++) {
		const candidate = hashId(`${block}:${content.trim()}#${salt}`).slice(0, 8);
		if (!existingIds.has(candidate)) return candidate;
	}
	return base;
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

function isWorkingContextUpdatedData(value: unknown): value is WorkingContextUpdatedEntryData {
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
