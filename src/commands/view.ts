import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { copyTextToClipboard } from "../clipboard.js";
import type { Runtime } from "../runtime.js";
import {
	type Entry,
	fullProjection,
	observationToSummaryLine,
	type Projection,
	reflectionToSummaryLine,
	visibleProjection,
} from "../session-ledger/index.js";
import { foldWorkingContext, WORKING_CONTEXT_BLOCKS } from "../working-context/index.js";

function firstArg(args: unknown): string | undefined {
	if (Array.isArray(args)) return typeof args[0] === "string" ? args[0] : undefined;
	if (typeof args === "string") return args.trim().split(/\s+/)[0];
	if (args && typeof args === "object" && "mode" in args) {
		const mode = (args as { mode?: unknown }).mode;
		return typeof mode === "string" ? mode : undefined;
	}
	return undefined;
}

function renderList<T>(items: T[], render: (item: T) => string, empty: string): string {
	return items.length > 0 ? items.map(render).join("\n") : empty;
}

function renderWorkingContextSection(entries: Entry[]): string[] {
	const wc = foldWorkingContext(entries);
	const blockTexts: string[] = [];
	for (const block of WORKING_CONTEXT_BLOCKS) {
		const lines = wc.blocks[block];
		if (lines.length === 0) continue;
		const body = lines.map((line) => `[${line.lineId}] ${line.content}`).join("\n");
		blockTexts.push(`[${block}]\n${body}`);
	}
	if (blockTexts.length === 0) return [];
	return ["── Working context ──", blockTexts.join("\n\n"), ""];
}

function renderContentOnlyProjection(
	entries: Entry[],
	projection: Projection,
	emptyScope: "visible" | "recorded",
): string {
	return [
		...renderWorkingContextSection(entries),
		"── Reflections ──",
		renderList(projection.reflections, reflectionToSummaryLine, `No ${emptyScope} reflections.`),
		"",
		"── Observations ──",
		renderList(projection.observations, observationToSummaryLine, `No ${emptyScope} observations.`),
	].join("\n");
}

interface ViewCommandOptions {
	copyToClipboard?: (text: string) => Promise<boolean>;
}

export function registerViewCommand(pi: ExtensionAPI, runtime: Runtime, options: ViewCommandOptions = {}): void {
	const copyToClipboard = options.copyToClipboard ?? copyTextToClipboard;

	pi.registerCommand("amnesia:view", {
		description: "Print and copy amnesia memory content (visible by default, full for recorded memory)",
		handler: async (args, ctx) => {
			runtime.ensureConfig(ctx.cwd);
			const entries = ctx.sessionManager.getBranch() as Entry[];
			const mode = firstArg(args);

			const notifyWithCopy = async (output: string) => {
				const copied = await copyToClipboard(output).catch(() => false);
				ctx.ui.notify(
					copied
						? `${output}\n\nCopied /amnesia:view output to clipboard.`
						: `${output}\n\nWarning: failed to copy /amnesia:view output to clipboard.`,
					"info",
				);
			};

			if (mode === "full") {
				await notifyWithCopy(renderContentOnlyProjection(entries, fullProjection(entries), "recorded"));
				return;
			}

			if (mode && mode !== "visible") {
				ctx.ui.notify("Usage: /amnesia:view [full]", "info");
				return;
			}

			await notifyWithCopy(renderContentOnlyProjection(entries, visibleProjection(entries), "visible"));
		},
	});
}
