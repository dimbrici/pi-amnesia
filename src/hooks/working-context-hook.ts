import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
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
 */
export function applyWorkingContextToSections(entries: readonly Entry[], sections: Record<string, string>): void {
	const rendered = renderWorkingContextSections(foldWorkingContext(entries));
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
		applyWorkingContextToSections(entries, sections);
	});
}
