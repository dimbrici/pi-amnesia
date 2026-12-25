import type { Entry } from "../session-ledger/types.js";
import { estimateStringTokens } from "../tokens.js";
import {
	BLOCK_LIMITS_TOKENS,
	type BlockName,
	CURATOR_MANAGED_BLOCKS,
	isCuratorManagedBlock,
	isWorkingContextUpdatedEntry,
	type WorkingContextAuthor,
	type WorkingContextEdit,
} from "./types.js";

export type WorkingContextLine = {
	lineId: string;
	block: BlockName;
	content: string;
	author: WorkingContextAuthor;
	timestamp: string;
	tokenCount: number;
	sourceReflectionId?: string;
};

export type WorkingContextHistoryEntry = {
	kind: WorkingContextEdit["kind"];
	author: WorkingContextAuthor;
	block: BlockName;
	lineId: string;
	content?: string;
	reason?: string;
	timestamp: string;
};

export type FoldedWorkingContext = {
	blocks: Record<BlockName, WorkingContextLine[]>;
	history: WorkingContextHistoryEntry[];
	/** Line ids added, updated, or retired by the main model; curator cannot overwrite or re-add them (D-28). */
	modelOwnedLineIds: Set<string>;
	/** Normalized line contents retired or replaced by the main model in curator-managed blocks (D-28). */
	modelRejectedContents: Set<string>;
};

export type RejectedWorkingContextEdit = {
	edit: WorkingContextEdit;
	reason: string;
};

export type WorkingContextBatchOutcome = {
	accepted: WorkingContextEdit[];
	rejected: RejectedWorkingContextEdit[];
	state: FoldedWorkingContext;
};

function normalizeComparableContent(content: string): string {
	return content.trim().replace(/\s+/g, " ").toLowerCase();
}

function lineTokenCount(lineId: string, content: string): number {
	return estimateStringTokens(`[${lineId}] ${content}`);
}

export function blockTokenCount(lines: readonly WorkingContextLine[]): number {
	let total = 0;
	for (const line of lines) total += line.tokenCount;
	return total;
}

export function emptyWorkingContext(): FoldedWorkingContext {
	return {
		blocks: { project: [], user: [], task: [], notes: [] },
		history: [],
		modelOwnedLineIds: new Set<string>(),
		modelRejectedContents: new Set<string>(),
	};
}

/** True when at least one line in a curator-managed block is not model-owned. */
export function hasCuratorEditableLines(state: FoldedWorkingContext): boolean {
	return CURATOR_MANAGED_BLOCKS.some((block) =>
		state.blocks[block].some((line) => !state.modelOwnedLineIds.has(line.lineId)),
	);
}

function cloneWorkingContext(state: FoldedWorkingContext): FoldedWorkingContext {
	return {
		blocks: {
			project: state.blocks.project.map((line) => ({ ...line })),
			user: state.blocks.user.map((line) => ({ ...line })),
			task: state.blocks.task.map((line) => ({ ...line })),
			notes: state.blocks.notes.map((line) => ({ ...line })),
		},
		history: state.history.map((item) => ({ ...item })),
		modelOwnedLineIds: new Set(state.modelOwnedLineIds),
		modelRejectedContents: new Set(state.modelRejectedContents),
	};
}

function recordManagedRejectionState(
	state: FoldedWorkingContext,
	edit: WorkingContextEdit,
	previousContent?: string,
): void {
	if (!isCuratorManagedBlock(edit.block)) return;
	if (edit.kind === "retire") {
		if (previousContent) state.modelRejectedContents.add(normalizeComparableContent(previousContent));
		return;
	}
	const nextComparable = normalizeComparableContent(edit.content);
	if (edit.kind === "update" && previousContent) {
		const prevComparable = normalizeComparableContent(previousContent);
		if (prevComparable !== nextComparable) state.modelRejectedContents.add(prevComparable);
	}
	state.modelRejectedContents.delete(nextComparable);
}

function recordOwnership(
	state: FoldedWorkingContext,
	edit: WorkingContextEdit,
	author: WorkingContextAuthor,
	previousContent?: string,
): void {
	if (author !== "model") return;
	state.modelOwnedLineIds.add(edit.lineId);
	recordManagedRejectionState(state, edit, previousContent);
}

function recordHistory(
	state: FoldedWorkingContext,
	edit: WorkingContextEdit,
	author: WorkingContextAuthor,
	retiredContent?: string,
): void {
	const content = edit.kind === "retire" ? retiredContent : edit.content;
	state.history.push({
		kind: edit.kind,
		author,
		block: edit.block,
		lineId: edit.lineId,
		...(content ? { content } : {}),
		...(edit.reason ? { reason: edit.reason } : {}),
		timestamp: edit.timestamp,
	});
}

function applySingleEditUnchecked(
	state: FoldedWorkingContext,
	edit: WorkingContextEdit,
	author: WorkingContextAuthor,
): void {
	const lines = state.blocks[edit.block];
	const idx = lines.findIndex((line) => line.lineId === edit.lineId);
	if (edit.kind === "retire") {
		const removed = idx >= 0 ? lines.splice(idx, 1)[0] : undefined;
		recordOwnership(state, edit, author, removed?.content);
		recordHistory(state, edit, author, removed?.content);
		return;
	}
	const previousContent = idx >= 0 ? lines[idx].content : undefined;
	const nextLine: WorkingContextLine = {
		lineId: edit.lineId,
		block: edit.block,
		content: edit.content,
		author,
		timestamp: edit.timestamp,
		tokenCount: lineTokenCount(edit.lineId, edit.content),
		...(edit.sourceReflectionId ? { sourceReflectionId: edit.sourceReflectionId } : {}),
	};
	if (idx >= 0) lines[idx] = nextLine;
	else lines.push(nextLine);
	recordOwnership(state, edit, author, previousContent);
	recordHistory(state, edit, author);
}

function checkCuratorPermissions(state: FoldedWorkingContext, edit: WorkingContextEdit): string | undefined {
	if (!isCuratorManagedBlock(edit.block)) {
		return `block ${edit.block} is reserved for the main model's free use`;
	}
	if (state.modelOwnedLineIds.has(edit.lineId)) {
		return `line ${edit.lineId} is owned by the main model`;
	}
	if (edit.kind !== "retire" && state.modelRejectedContents.has(normalizeComparableContent(edit.content))) {
		return "content was previously retired or replaced by the main model";
	}
	return undefined;
}

/**
 * Fold all `amnesia.working_context.updated` entries along the branch into the
 * live working-context blocks, edit history, and model-ownership sets.
 */
export function foldWorkingContext(entries: readonly Entry[]): FoldedWorkingContext {
	const state = emptyWorkingContext();
	for (const entry of entries) {
		if (!isWorkingContextUpdatedEntry(entry)) continue;
		for (const edit of entry.data.edits) {
			if (entry.data.author === "curator" && checkCuratorPermissions(state, edit)) continue;
			applySingleEditUnchecked(state, edit, entry.data.author);
		}
	}
	return state;
}

/** Reflection ids currently pinned in automatic working-context blocks (`project`, `user`, `task`). */
export function pinnedReflectionIds(entries: readonly Entry[]): Set<string> {
	const folded = foldWorkingContext(entries);
	const ids = new Set<string>();
	for (const block of CURATOR_MANAGED_BLOCKS) {
		for (const line of folded.blocks[block]) {
			if (line.author === "curator" && line.sourceReflectionId) {
				ids.add(line.sourceReflectionId);
			}
		}
	}
	return ids;
}

function checkEditExistence(existingIndex: number, edit: WorkingContextEdit): string | undefined {
	if (edit.kind === "add") {
		return existingIndex >= 0 ? `line ${edit.lineId} already exists in ${edit.block}` : undefined;
	}
	return existingIndex < 0 ? `line ${edit.lineId} does not exist in ${edit.block}` : undefined;
}

function checkDuplicateAndBudget(
	lines: readonly WorkingContextLine[],
	existingIndex: number,
	edit: Exclude<WorkingContextEdit, { kind: "retire" }>,
	limit: number,
): string | undefined {
	const comparable = normalizeComparableContent(edit.content);
	const duplicate = lines.some(
		(line, i) => i !== existingIndex && normalizeComparableContent(line.content) === comparable,
	);
	if (duplicate) return `duplicate line content already present in ${edit.block}`;
	const replacedTokens = existingIndex >= 0 ? lines[existingIndex].tokenCount : 0;
	const nextTokens = blockTokenCount(lines) - replacedTokens + lineTokenCount(edit.lineId, edit.content);
	if (nextTokens > limit) {
		return `${edit.block} would reach ~${nextTokens} tokens (limit ${limit}); retire or shorten lines first`;
	}
	return undefined;
}

function checkEditStructureAndBudget(
	state: FoldedWorkingContext,
	edit: WorkingContextEdit,
	limit: number,
): string | undefined {
	const lines = state.blocks[edit.block];
	const existingIndex = lines.findIndex((line) => line.lineId === edit.lineId);
	const existenceError = checkEditExistence(existingIndex, edit);
	if (existenceError || edit.kind === "retire") return existenceError;
	return checkDuplicateAndBudget(lines, existingIndex, edit, limit);
}

/**
 * Validate and simulate a batch of proposed edits sequentially against the
 * current working context. Applying accepted edits in order lets a `retire`
 * free space for a subsequent `add` within the same batch.
 */
export function applyWorkingContextEdits(options: {
	state: FoldedWorkingContext;
	edits: readonly WorkingContextEdit[];
	author: WorkingContextAuthor;
	limits?: Readonly<Record<BlockName, number>>;
}): WorkingContextBatchOutcome {
	const limits = options.limits ?? BLOCK_LIMITS_TOKENS;
	const nextState = cloneWorkingContext(options.state);
	const accepted: WorkingContextEdit[] = [];
	const rejected: RejectedWorkingContextEdit[] = [];

	for (const edit of options.edits) {
		const permissionError = options.author === "curator" ? checkCuratorPermissions(nextState, edit) : undefined;
		const validationError = permissionError ?? checkEditStructureAndBudget(nextState, edit, limits[edit.block]);
		if (validationError) {
			rejected.push({ edit, reason: validationError });
			continue;
		}
		applySingleEditUnchecked(nextState, edit, options.author);
		accepted.push(edit);
	}

	return { accepted, rejected, state: nextState };
}
