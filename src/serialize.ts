import type { Message, TextContent, ToolResultMessage } from "@earendil-works/pi-ai";
import { isAmnesiaInternalMessage } from "./session-ledger/progress.js";
import { estimateStringTokens } from "./tokens.js";

function pad(n: number): string {
	return n.toString().padStart(2, "0");
}

function fmtLocal(d: Date): string {
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatTimestamp(v: number | string | undefined): string {
	if (v === undefined) return "????-??-?? ??:??";
	const d = new Date(v);
	return Number.isNaN(d.getTime()) ? "????-??-?? ??:??" : fmtLocal(d);
}

export function formatRecallTimestamp(...values: Array<number | string | undefined>): string {
	for (const v of values) {
		if (v === undefined) continue;
		const d = new Date(v);
		if (!Number.isNaN(d.getTime())) return fmtLocal(d);
	}
	return "Unknown time";
}

function renderThinkingBlock(
	record: Record<string, unknown>,
	options: { omitRedactedThinking?: boolean; includeThinking?: boolean },
): string | null {
	if (options.omitRedactedThinking && record.redacted === true) return null;
	if (options.includeThinking && typeof record.thinking === "string") return `[thinking: ${record.thinking}]`;
	return "[non-text content omitted]";
}

function renderContentBlock(
	block: unknown,
	options: { omitRedactedThinking?: boolean; includeThinking?: boolean },
): string | null {
	if (!block || typeof block !== "object") return "[non-text content omitted]";
	const record = block as Record<string, unknown>;
	if (record.type === "text" && typeof record.text === "string") return record.text;
	if (record.type === "thinking") return renderThinkingBlock(record, options);
	if (record.type === "toolCall" && typeof record.name === "string") {
		return `[${record.name}(${JSON.stringify(record.arguments ?? {})})]`;
	}
	return "[non-text content omitted]";
}

function textAndPlaceholders(
	content: unknown,
	options: { omitRedactedThinking?: boolean; includeThinking?: boolean } = {},
): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "[non-text content omitted]";

	const parts: string[] = [];
	for (const block of content) {
		const rendered = renderContentBlock(block, options);
		if (rendered !== null) parts.push(rendered);
	}
	return parts.join("\n");
}

function textOnly(content: unknown): string {
	if (content == null) return "";
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((b): b is TextContent => b?.type === "text" && typeof b.text === "string")
		.map((b) => b.text)
		.join("\n");
}

/** Shape of pi's BashExecutionMessage (not exported from pi's entry point). */
type BashExecutionMessage = {
	role: "bashExecution";
	command?: string;
	output?: string;
	exitCode?: number | null;
	cancelled?: boolean;
	truncated?: boolean;
	timestamp?: number;
	excludeFromContext?: boolean;
};

/** Mirrors pi's bashExecutionToText: the command, its output and how it ended. */
function bashExecutionText(msg: BashExecutionMessage): string {
	let text = `Ran \`${msg.command ?? ""}\`\n`;
	text += msg.output ? `\`\`\`\n${msg.output}\n\`\`\`` : "(no output)";
	if (msg.cancelled) text += "\n\n(command cancelled)";
	else if (msg.exitCode !== null && msg.exitCode !== undefined && msg.exitCode !== 0) {
		text += `\n\nCommand exited with code ${msg.exitCode}`;
	}
	if (msg.truncated) text += "\n\n[output truncated]";
	return text;
}

function asBashExecution(msg: unknown): BashExecutionMessage | undefined {
	if (typeof msg !== "object" || msg === null) return undefined;
	return (msg as { role?: unknown }).role === "bashExecution" ? (msg as BashExecutionMessage) : undefined;
}

export function serializeConversation(messages: Message[]): string {
	return messages
		.map((msg): string | null => {
			const time = formatTimestamp(msg.timestamp);
			const bash = asBashExecution(msg);
			if (bash) {
				// `!!cmd` runs never enter the model's context, so there is nothing to preserve.
				if (bash.excludeFromContext) return null;
				return `[User bash @ ${time}]: ${bashExecutionText(bash)}`;
			}
			if (msg.role === "user") {
				if ((msg as { role?: unknown }).role === "system") return null;
				const text = textOnly(msg.content);
				return `[User @ ${time}]: ${text}`;
			}
			if (msg.role === "assistant") {
				const body = textAndPlaceholders(msg.content, {
					includeThinking: true,
					omitRedactedThinking: true,
				})
					.split("\n")
					.filter(Boolean)
					.join("\n");
				if (!body) return null;
				return `[Assistant @ ${time}]: ${body}`;
			}
			if ((msg as { role?: unknown }).role === "system") return null;
			const text = textOnly(msg.content);
			return `[Tool result for ${(msg as ToolResultMessage).toolName} @ ${time}]: ${text}`;
		})
		.filter((line): line is string => line !== null)
		.join("\n\n");
}

export function nowTimestamp(): string {
	return fmtLocal(new Date());
}

export const MAX_RECORD_CONTENT_CHARS = 10_000;

export function truncateRecordContent(content: string): string {
	if (content.length <= MAX_RECORD_CONTENT_CHARS) return content;
	const head = content.slice(0, MAX_RECORD_CONTENT_CHARS);
	const dropped = content.length - MAX_RECORD_CONTENT_CHARS;
	return `${head} … [truncated ${dropped} chars]`;
}

export type RenderableEntry = {
	type: string;
	id?: string;
	timestamp?: string;
	message?: unknown;
	customType?: string;
	content?: unknown;
	summary?: unknown;
};

function customMessageLabel(customType: string | undefined, recallFormat: boolean): string {
	const prefix = recallFormat ? "Custom message" : "Custom";
	return customType ? `${prefix} (${customType})` : prefix;
}

function renderCustomMessage(entry: RenderableEntry, options: { recallFormat: boolean }): string {
	const time = options.recallFormat ? formatRecallTimestamp(entry.timestamp) : formatTimestamp(entry.timestamp);
	const text = options.recallFormat ? textAndPlaceholders(entry.content) : textOnly(entry.content);
	return `[${customMessageLabel(entry.customType, options.recallFormat)} @ ${time}]: ${text}`;
}

export function serializeBranchEntries(entries: RenderableEntry[]): string {
	const blocks: string[] = [];
	for (const entry of entries) {
		if (entry.type === "message" && entry.message) {
			const part = serializeConversation([entry.message as Message]);
			if (part) blocks.push(part);
			continue;
		}
		if (entry.type === "custom_message") {
			blocks.push(renderCustomMessage(entry, { recallFormat: false }));
			continue;
		}
		if (entry.type === "branch_summary" && typeof entry.summary === "string") {
			const time = formatTimestamp(entry.timestamp);
			blocks.push(`[Branch summary @ ${time}]: ${entry.summary}`);
		}
	}
	return blocks.join("\n\n");
}

export type SourceAddressedSerialization = {
	text: string;
	sourceEntryIds: string[];
	estimatedTokens: number;
	truncatedSourceEntryIds: string[];
};

export type SourceAddressedSerializationOptions = {
	/** Maximum estimated tokens in the final source-addressed text. */
	maxTokens?: number;
};

const SOURCE_OMISSION_MARKER =
	"\n\n[… middle omitted: source exceeds observer input budget; original source remains in the session ledger …]\n\n";

function truncateSourceBlockToTokenBudget(label: string, rendered: string, maxTokens: number): string | undefined {
	const required = `${label}\n${SOURCE_OMISSION_MARKER}`;
	if (estimateStringTokens(required) > maxTokens) return undefined;
	const full = `${label}\n${rendered}`;
	if (estimateStringTokens(full) <= maxTokens) return full;
	const maxChars = Math.max(1, maxTokens * 4);
	const fixed = `${label}\n${SOURCE_OMISSION_MARKER}`;
	const retainedChars = maxChars - fixed.length;
	const headChars = Math.ceil(retainedChars / 2);
	const tailChars = retainedChars - headChars;
	return `${label}\n${rendered.slice(0, headChars)}${SOURCE_OMISSION_MARKER}${tailChars > 0 ? rendered.slice(-tailChars) : ""}`;
}

function isSourceRenderableEntry(entry: RenderableEntry): boolean {
	if (isAmnesiaInternalMessage({ type: entry.type, customType: entry.customType })) return false;
	if (entry.type === "message" && (entry.message as { role?: unknown } | undefined)?.role === "system") return false;
	return entry.type === "message" || entry.type === "custom_message" || entry.type === "branch_summary";
}

function renderAddressedEntry(entry: RenderableEntry): { id: string; label: string; rendered: string } | undefined {
	if (!entry.id || !isSourceRenderableEntry(entry)) return undefined;
	const rendered = serializeBranchEntries([entry]);
	if (!rendered.trim()) return undefined;
	return { id: entry.id, label: `[Source entry id: ${entry.id}]`, rendered };
}

/**
 * Serialize complete source entries up to the token budget. If the first entry
 * alone exceeds the budget, include a clearly marked head/tail excerpt so one
 * pathological tool result cannot permanently block observation coverage.
 * The original ledger entry is never modified and remains recallable by id.
 */
export function serializeSourceAddressedBranchEntries(
	entries: RenderableEntry[],
	options: SourceAddressedSerializationOptions = {},
): SourceAddressedSerialization {
	const blocks: string[] = [];
	const sourceEntryIds: string[] = [];
	const truncatedSourceEntryIds: string[] = [];
	const maxTokens = options.maxTokens;
	let estimatedTokens = 0;

	for (const entry of entries) {
		const addressed = renderAddressedEntry(entry);
		if (!addressed) continue;
		const block = `${addressed.label}\n${addressed.rendered}`;
		const separator = blocks.length > 0 ? "\n\n" : "";
		const blockTokens = estimateStringTokens(`${separator}${block}`);

		if (maxTokens !== undefined && estimatedTokens + blockTokens > maxTokens) {
			if (blocks.length === 0) {
				const excerpt = truncateSourceBlockToTokenBudget(addressed.label, addressed.rendered, maxTokens);
				if (excerpt) {
					blocks.push(excerpt);
					sourceEntryIds.push(addressed.id);
					truncatedSourceEntryIds.push(addressed.id);
				}
			}
			break;
		}

		blocks.push(block);
		sourceEntryIds.push(addressed.id);
		estimatedTokens += blockTokens;
	}

	const text = blocks.join("\n\n");
	return { text, sourceEntryIds, estimatedTokens: estimateStringTokens(text), truncatedSourceEntryIds };
}

function renderRecallMessage(entry: RenderableEntry): string | null {
	if (!entry.message || typeof entry.message !== "object") return null;
	const msg = entry.message as Message;
	const time = formatRecallTimestamp(msg.timestamp, entry.timestamp);
	const bash = asBashExecution(msg);
	if (bash) {
		const note = bash.excludeFromContext ? " (excluded from context)" : "";
		return `[User bash${note} @ ${time}]: ${bashExecutionText(bash)}`;
	}
	if (msg.role === "user") {
		return `[User @ ${time}]: ${textAndPlaceholders(msg.content)}`;
	}
	if (msg.role === "assistant") {
		const body = textAndPlaceholders(msg.content, {
			includeThinking: true,
			omitRedactedThinking: true,
		})
			.split("\n")
			.filter(Boolean)
			.join("\n");
		if (!body) return null;
		return `[Assistant @ ${time}]: ${body}`;
	}
	if ((msg as { role?: unknown }).role === "system") return null;
	return `[Tool result: ${(msg as ToolResultMessage).toolName} @ ${time}]: ${textAndPlaceholders(msg.content)}`;
}

export function renderRecallSourceEntry(entry: RenderableEntry): string | null {
	if (entry.type === "message") return renderRecallMessage(entry);
	if (entry.type === "custom_message") return renderCustomMessage(entry, { recallFormat: true });
	if (entry.type === "branch_summary" && typeof entry.summary === "string") {
		const time = formatRecallTimestamp(entry.timestamp);
		return `[Branch summary @ ${time}]: ${entry.summary}`;
	}
	return null;
}

export function renderRecallSourceEntries(entries: RenderableEntry[]): string {
	return entries
		.map(renderRecallSourceEntry)
		.filter((block): block is string => block !== null && block.trim().length > 0)
		.join("\n\n");
}
