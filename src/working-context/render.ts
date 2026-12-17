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

function sanitizeSectionText(text: string): string {
	return text.replace(SECTION_XML_TAG_PATTERN, (match) => match.replace(/^</, "&lt;"));
}

export type RenderWorkingContextOptions = {
	limits?: Readonly<Record<BlockName, number>>;
	/**
	 * Active reflection IDs from the session ledger. When provided, automatic
	 * (`author: "curator"`) lines linked to a superseded/inactive reflection are
	 * omitted from the rendered prompt sections.
	 */
	activeReflectionIds?: ReadonlySet<string>;
};

function isSupersededCuratorLine(line: WorkingContextLine, activeReflectionIds?: ReadonlySet<string>): boolean {
	return (
		line.author === "curator" &&
		line.sourceReflectionId !== undefined &&
		activeReflectionIds !== undefined &&
		!activeReflectionIds.has(line.sourceReflectionId)
	);
}

function renderBlockSection(
	block: BlockName,
	folded: FoldedWorkingContext,
	limits: Readonly<Record<BlockName, number>> = BLOCK_LIMITS_TOKENS,
	activeReflectionIds?: ReadonlySet<string>,
): string | undefined {
	const lines = activeReflectionIds
		? folded.blocks[block].filter((line) => !isSupersededCuratorLine(line, activeReflectionIds))
		: folded.blocks[block];
	if (lines.length === 0) return undefined;
	const used = blockTokenCount(lines);
	const limit = limits[block];
	const header = `Purpose: ${BLOCK_DESCRIPTIONS[block]}\nUsage: ~${used} / ${limit} tokens`;
	const body = lines.map((line) => `[${line.lineId}] ${sanitizeSectionText(line.content)}`).join("\n");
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
	const activeReflectionIds = isLimitsRecord(limitsOrOptions) ? undefined : limitsOrOptions?.activeReflectionIds;
	const sections: Record<string, string> = {};
	for (const block of WORKING_CONTEXT_BLOCKS) {
		const rendered = renderBlockSection(block, folded, limits, activeReflectionIds);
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
 * (scoped to `options.blocks`) for the curator prompt and tool feedback.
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
