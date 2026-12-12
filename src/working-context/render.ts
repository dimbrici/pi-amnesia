import { blockTokenCount, type FoldedWorkingContext, type WorkingContextHistoryEntry } from "./fold.js";
import {
	BLOCK_DESCRIPTIONS,
	BLOCK_LIMITS_TOKENS,
	BLOCK_SECTION_NAMES,
	type BlockName,
	WORKING_CONTEXT_BLOCKS,
} from "./types.js";

const DEFAULT_HISTORY_LIMIT = 20;

export function renderBlockSection(
	block: BlockName,
	folded: FoldedWorkingContext,
	limits: Readonly<Record<BlockName, number>> = BLOCK_LIMITS_TOKENS,
): string | undefined {
	const lines = folded.blocks[block];
	if (lines.length === 0) return undefined;
	const used = blockTokenCount(lines);
	const limit = limits[block];
	const header = `Purpose: ${BLOCK_DESCRIPTIONS[block]}\nUsage: ~${used} / ${limit} tokens`;
	const body = lines.map((line) => `[${line.lineId}] ${line.content}`).join("\n");
	return `${header}\n\n${body}`;
}

/**
 * Render non-empty working-context blocks keyed by Pi 1.8 system-prompt
 * section name (`amnesia_project`, `amnesia_user`, `amnesia_task`,
 * `amnesia_notes`) in stable-first order (D-17, D-51).
 */
export function renderWorkingContextSections(
	folded: FoldedWorkingContext,
	limits: Readonly<Record<BlockName, number>> = BLOCK_LIMITS_TOKENS,
): Record<string, string> {
	const sections: Record<string, string> = {};
	for (const block of WORKING_CONTEXT_BLOCKS) {
		const rendered = renderBlockSection(block, folded, limits);
		if (rendered) sections[BLOCK_SECTION_NAMES[block]] = rendered;
	}
	return sections;
}

function formatHistoryLine(item: WorkingContextHistoryEntry): string {
	const reason = item.reason ? ` (${item.reason})` : "";
	const content = item.content ? `: ${item.content}` : "";
	return `- ${item.timestamp} [${item.author}] ${item.kind} ${item.block} [${item.lineId}]${content}${reason}`;
}

function formatBlockForInspection(
	block: BlockName,
	folded: FoldedWorkingContext,
	limits: Readonly<Record<BlockName, number>>,
): string {
	const lines = folded.blocks[block];
	const used = blockTokenCount(lines);
	const limit = limits[block];
	const header = `### ${block} (~${used} / ${limit} tokens) — ${BLOCK_DESCRIPTIONS[block]}`;
	if (lines.length === 0) return `${header}\n(empty)`;
	const formatted = lines.map((line) => {
		const ownerTag = line.author === "model" ? " [model]" : "";
		return `[${line.lineId}]${ownerTag} ${line.content}`;
	});
	return `${header}\n${formatted.join("\n")}`;
}

/**
 * Format current working-context blocks and recent edit/rejection history for
 * the curator prompt, `/amnesia:view`, and tool feedback.
 */
export function formatWorkingContextForPrompt(
	folded: FoldedWorkingContext,
	options: {
		limits?: Readonly<Record<BlockName, number>>;
		maxHistory?: number;
		blocks?: readonly BlockName[];
	} = {},
): string {
	const limits = options.limits ?? BLOCK_LIMITS_TOKENS;
	const maxHistory = options.maxHistory ?? DEFAULT_HISTORY_LIMIT;
	const blocks = options.blocks ?? WORKING_CONTEXT_BLOCKS;
	const blockSections = blocks.map((block) => formatBlockForInspection(block, folded, limits));
	const recentHistory = maxHistory > 0 ? folded.history.slice(-maxHistory) : [];
	if (recentHistory.length === 0) return blockSections.join("\n\n");
	const historySection = `### Recent working-context edit history\n${recentHistory.map(formatHistoryLine).join("\n")}`;
	return `${blockSections.join("\n\n")}\n\n${historySection}`;
}
