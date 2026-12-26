import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { hasArchivePages } from "../archive/storage.js";
import { fullProjection } from "../session-ledger/projection.js";
import type { Entry } from "../session-ledger/types.js";
import {
	BLOCK_SECTION_NAMES,
	foldWorkingContext,
	renderWorkingContextSections,
	WORKING_CONTEXT_BLOCKS,
} from "../working-context/index.js";

/**
 * Sync the live working-context blocks into Pi 1.8's mutable
 * `systemPromptOptions.sections` map (D-51). Pi diffs the resulting sections
 * against what the model currently has, appends one mid-conversation system
 * message patching only changed sections, and folds them into the leading
 * `systemMessage` at compaction.
 *
 * Automatic (`author: "curator"`) lines linked to a superseded/inactive
 * reflection are filtered out before rendering so cancelled instructions never
 * linger in the prompt even if the reflector has not yet retired them.
 */
export function applyWorkingContextToSections(
	entries: readonly Entry[],
	sections: Record<string, string>,
	options: { hasArchivePages?: boolean } = {},
): void {
	const activeReflectionsById = new Map(
		fullProjection(entries as Entry[]).reflections.map((reflection) => [reflection.id, reflection.content]),
	);
	const rendered = renderWorkingContextSections(foldWorkingContext(entries), {
		activeReflectionsById,
		hasArchivePages: options.hasArchivePages === true,
	});
	for (const block of WORKING_CONTEXT_BLOCKS) {
		const sectionName = BLOCK_SECTION_NAMES[block];
		const text = rendered[sectionName];
		if (text) sections[sectionName] = text;
		else delete sections[sectionName];
	}
}

export function registerWorkingContextHook(pi: ExtensionAPI): void {
	pi.on("before_agent_start", (event, ctx) => {
		const sections = event.systemPromptOptions?.sections;
		if (!sections) return;
		const entries = ctx.sessionManager.getBranch() as Entry[];
		const archiveExists = typeof ctx.cwd === "string" && ctx.cwd.length > 0 ? hasArchivePages(ctx.cwd) : false;
		applyWorkingContextToSections(entries, sections, { hasArchivePages: archiveExists });
	});
}
