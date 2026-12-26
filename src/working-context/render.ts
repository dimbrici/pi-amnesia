import { estimateStringTokens } from "../tokens.js";
import {
	blockTokenCount,
	type FoldedWorkingContext,
	type WorkingContextHistoryEntry,
	type WorkingContextLine,
} from "./fold.js";
import {
	BLOCK_DESCRIPTIONS,
	BLOCK_LIMITS_TOKENS,
	BLOCK_SECTION_NAMES,
	type BlockName,
	SECTION_XML_TAG_PATTERN,
	WORKING_CONTEXT_BLOCKS,
} from "./types.js";

const DEFAULT_HISTORY_LIMIT = 20;
const MAX_HISTORY_REASON_DISPLAY_CHARS = 200;

export const ARCHIVE_PRESENCE_LINE =
	"This project has saved archive notes from earlier sessions. Before implementing project-specific configuration, conventions, or integrations, check archive_search (list=true or query=...).";

function sanitizeSectionText(text: string): string {
	return text.replace(SECTION_XML_TAG_PATTERN, (match) => match.replace(/^</, "&lt;"));
}

export type RenderWorkingContextOptions = {
	limits?: Readonly<Record<BlockName, number>>;
	activeReflectionIds?: ReadonlySet<string>;
	/** Map of active reflection id -> live reflection content so pinned lines render the single source of truth. */
	activeReflectionsById?: ReadonlyMap<string, string>;
	/** Adds the constant archive presence note to the project block when saved pages exist. */
	hasArchivePages?: boolean;
};

function resolveLineForRender(
	line: WorkingContextLine,
	options: { activeReflectionIds?: ReadonlySet<string>; activeReflectionsById?: ReadonlyMap<string, string> },
): WorkingContextLine | undefined {
	if (line.author !== "curator" || line.sourceReflectionId === undefined) return line;
	if (options.activeReflectionsById !== undefined) {
		const liveContent = options.activeReflectionsById.get(line.sourceReflectionId);
		if (liveContent === undefined) return undefined;
		if (liveContent === line.content) return line;
		return {
			...line,
			content: liveContent,
			tokenCount: estimateStringTokens(`[${line.lineId}] ${liveContent}`),
		};
	}
	if (options.activeReflectionIds !== undefined && !options.activeReflectionIds.has(line.sourceReflectionId)) {
		return undefined;
	}
	return line;
}

function renderBlockSection(
	block: BlockName,
	folded: FoldedWorkingContext,
	limits: Readonly<Record<BlockName, number>> = BLOCK_LIMITS_TOKENS,
	resolution: { activeReflectionIds?: ReadonlySet<string>; activeReflectionsById?: ReadonlyMap<string, string> } = {},
	hasArchivePages = false,
): string | undefined {
	const lines: WorkingContextLine[] = [];
	for (const line of folded.blocks[block]) {
		const resolved = resolveLineForRender(line, resolution);
		if (resolved) lines.push(resolved);
	}
	// The archive note is prompt guidance, not an editable line, so it stays outside the token budget.
	const presence = block === "project" && hasArchivePages ? ARCHIVE_PRESENCE_LINE : undefined;
	if (lines.length === 0) return presence;
	const used = blockTokenCount(lines);
	const limit = limits[block];
	const header = `Purpose: ${BLOCK_DESCRIPTIONS[block]}\nUsage: ~${used} / ${limit} tokens`;
	const body = [
		...(presence ? [presence] : []),
		...lines.map((line) => `[${line.lineId}] ${sanitizeSectionText(line.content)}`),
	].join("\n");
	return `${header}\n\n${body}`;
}

function isLimitsRecord(
	value: Readonly<Record<BlockName, number>> | RenderWorkingContextOptions | undefined,
): value is Readonly<Record<BlockName, number>> {
	return value !== undefined && "project" in value;
}

/**
 * Render non-empty working-context blocks keyed by Pi 1.8 system-prompt
 * section name (`amnesia_project`, `amnesia_user`, `amnesia_task`,
 * `amnesia_notes`) in stable-first order (D-17, D-51).
 */
export function renderWorkingContextSections(
	folded: FoldedWorkingContext,
	limitsOrOptions?: Readonly<Record<BlockName, number>> | RenderWorkingContextOptions,
): Record<string, string> {
	const limits = isLimitsRecord(limitsOrOptions) ? limitsOrOptions : (limitsOrOptions?.limits ?? BLOCK_LIMITS_TOKENS);
	const resolution = isLimitsRecord(limitsOrOptions)
		? {}
		: {
				activeReflectionIds: limitsOrOptions?.activeReflectionIds,
				activeReflectionsById: limitsOrOptions?.activeReflectionsById,
			};
	const hasArchivePages = !isLimitsRecord(limitsOrOptions) && limitsOrOptions?.hasArchivePages === true;
	const sections: Record<string, string> = {};
	for (const block of WORKING_CONTEXT_BLOCKS) {
		const rendered = renderBlockSection(block, folded, limits, resolution, hasArchivePages);
		if (rendered) sections[BLOCK_SECTION_NAMES[block]] = rendered;
	}
	return sections;
}

function formatHistoryLine(item: WorkingContextHistoryEntry): string {
	const boundedReason = item.reason ? item.reason.slice(0, MAX_HISTORY_REASON_DISPLAY_CHARS) : undefined;
	const reason = boundedReason ? ` (${boundedReason})` : "";
	const content = item.content ? `: ${item.content}` : "";
	return `- ${item.timestamp} [${item.author}] ${item.kind} ${item.block} [${item.lineId}]${content}${reason}`;
}

function formatBlockForInspection(
	block: BlockName,
	folded: FoldedWorkingContext,
	limits: Readonly<Record<BlockName, number>>,
	activeReflectionIds?: ReadonlySet<string>,
): string {
	const lines = folded.blocks[block];
	const used = blockTokenCount(lines);
	const limit = limits[block];
	const header = `### ${block} (~${used} / ${limit} tokens) — ${BLOCK_DESCRIPTIONS[block]}`;
	if (lines.length === 0) return `${header}\n(empty)`;
	const formatted = lines.map((line) => {
		const ownerTag = line.author === "model" ? " [model]" : "";
		const refTag = line.sourceReflectionId
			? ` [ref:${line.sourceReflectionId}${activeReflectionIds && !activeReflectionIds.has(line.sourceReflectionId) ? " superseded" : ""}]`
			: "";
		return `[${line.lineId}]${ownerTag}${refTag} ${line.content}`;
	});
	return `${header}\n${formatted.join("\n")}`;
}

/**
 * Format current working-context blocks and recent accepted edit history
 * (scoped to `options.blocks`) for the reflector prompt and tool feedback.
 */
export function formatWorkingContextForPrompt(
	folded: FoldedWorkingContext,
	options: {
		limits?: Readonly<Record<BlockName, number>>;
		maxHistory?: number;
		blocks?: readonly BlockName[];
		activeReflectionIds?: ReadonlySet<string>;
	} = {},
): string {
	const limits = options.limits ?? BLOCK_LIMITS_TOKENS;
	const maxHistory = options.maxHistory ?? DEFAULT_HISTORY_LIMIT;
	const blocks = options.blocks ?? WORKING_CONTEXT_BLOCKS;
	const allowedBlocks = new Set<BlockName>(blocks);
	const blockSections = blocks.map((block) =>
		formatBlockForInspection(block, folded, limits, options.activeReflectionIds),
	);
	const recentHistory =
		maxHistory > 0 ? folded.history.filter((item) => allowedBlocks.has(item.block)).slice(-maxHistory) : [];
	if (recentHistory.length === 0) return blockSections.join("\n\n");
	const historySection = `### Recent working-context edit history\n${recentHistory.map(formatHistoryLine).join("\n")}`;
	return `${blockSections.join("\n\n")}\n\n${historySection}`;
}
