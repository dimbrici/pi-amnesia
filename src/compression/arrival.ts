import { createHash } from "node:crypto";
import { ERROR_RE } from "../guard/compress/log.js";
import { compressText } from "../guard/guard.js";
import { Store } from "../guard/store.js";
import type { Entry } from "../session-ledger/index.js";
import { estimateStringTokens } from "../tokens.js";

export const ARRIVAL_COMPRESSED = "amnesia.output.compressed";
type TextBlock = { type: "text"; text: string };
type Block = { type: string; text?: string };
type ArrivalMessage = {
	role: string;
	toolCallId?: string;
	toolName?: string;
	content?: unknown;
	nestedCalls?: { complete: boolean; calls: { name: string }[] };
};
export type CompressionPlan = {
	toolCallId: string;
	toolName: string;
	blocks: { index: number; originalHash: string; text: string }[];
};

const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const isText = (block: Block): block is TextBlock => block?.type === "text" && typeof block.text === "string";

function mayCompress(message: ArrivalMessage): boolean {
	if (message.role !== "toolResult" || !message.toolCallId || !message.toolName) return false;
	if (message.toolName === "read" || message.toolName === "recall") return false;
	const nested = message.nestedCalls;
	return !nested || (nested.complete && !nested.calls.some((call) => call.name === "read" || call.name === "recall"));
}

function compressPreservingErrors(text: string, toolName: string): string {
	const summary = compressText(text, toolName, new Store()) as string;
	if (summary === text) return text;
	const kept = new Set(summary.split("\n"));
	const missing = text.split("\n").filter((line) => ERROR_RE.test(line) && !kept.has(line));
	const result = missing.length ? `${summary}\nAdditional diagnostics:\n${missing.join("\n")}` : summary;
	return result.length < text.length * 0.8 ? result : text;
}

/** Prepare once before the result's first provider request; the raw session message stays intact. */
export function planArrivalCompression(message: ArrivalMessage, threshold: number): CompressionPlan | undefined {
	if (!(threshold > 0) || !mayCompress(message) || !Array.isArray(message.content)) return undefined;
	const content = message.content as Block[];
	const tokens = content.reduce((total, block) => total + (isText(block) ? estimateStringTokens(block.text) : 0), 0);
	if (tokens <= threshold) return undefined;
	const blocks: CompressionPlan["blocks"] = [];
	content.forEach((block, index) => {
		if (!isText(block)) return;
		const text = compressPreservingErrors(block.text, message.toolName as string);
		if (text !== block.text) blocks.push({ index, originalHash: digest(block.text), text });
	});
	return blocks.length
		? { toolCallId: message.toolCallId as string, toolName: message.toolName as string, blocks }
		: undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPlan(value: unknown): value is CompressionPlan {
	if (!isRecord(value) || typeof value.toolCallId !== "string" || typeof value.toolName !== "string") return false;
	return (
		Array.isArray(value.blocks) &&
		value.blocks.every(
			(block: unknown) =>
				isRecord(block) &&
				Number.isSafeInteger(block.index) &&
				(block.index as number) >= 0 &&
				typeof block.originalHash === "string" &&
				/^[a-f0-9]{64}$/.test(block.originalHash) &&
				typeof block.text === "string",
		)
	);
}

export function arrivalPlans(entries: readonly Entry[]): CompressionPlan[] {
	return entries.flatMap((entry) =>
		entry.type === "custom" && entry.customType === ARRIVAL_COMPRESSED && isPlan(entry.data) ? [entry.data] : [],
	);
}

const planKey = (call: string, tool: string) => JSON.stringify([call, tool]);

export function indexArrivalPlans(entries: readonly Entry[]): Map<string, CompressionPlan["blocks"]> {
	const plans = new Map<string, CompressionPlan["blocks"]>();
	for (const plan of arrivalPlans(entries)) {
		const key = planKey(plan.toolCallId, plan.toolName);
		if (!plans.has(key)) plans.set(key, plan.blocks);
	}
	return plans;
}

/** Rebuild the same immutable view after reload or fork, regardless of current settings. */
export function applyArrivalPlan<T extends { role: string }>(
	message: T,
	plans: ReadonlyMap<string, CompressionPlan["blocks"]>,
): T {
	const tool = message as ArrivalMessage;
	if (tool.role !== "toolResult" || !tool.toolCallId || !tool.toolName || !Array.isArray(tool.content)) return message;
	const plan = plans.get(planKey(tool.toolCallId, tool.toolName));
	if (!plan) return message;
	const original = tool.content as Block[];
	let content: Block[] | undefined;
	for (const { index, originalHash, text } of plan) {
		const block = original[index];
		if (!isText(block) || text.length >= block.text.length || digest(block.text) !== originalHash) continue;
		content ??= [...original];
		content[index] = { ...block, text };
	}
	return content ? { ...message, content } : message;
}

export function projectArrivalCompression<T extends { role: string }>(messages: T[], entries: readonly Entry[]): T[] {
	const plans = indexArrivalPlans(entries);
	if (plans.size === 0) return messages;
	const result = messages.map((message) => applyArrivalPlan(message, plans));
	return result.some((message, index) => message !== messages[index]) ? result : messages;
}
