import { type AgentContext, type AgentLoopConfig, type AgentTool, agentLoop } from "@earendil-works/pi-agent-core";
import type { Api, Message, Model, ModelThinkingLevel } from "@earendil-works/pi-ai";
import { AGENT_LOOP_MAX_TOKENS, boundedMaxTokens } from "../model-budget.js";
import { logAgentStreamError } from "./stream-errors.js";
import { resolveWorkerStreamSimple, type StreamableModelRegistry, type WorkerStreamSimple } from "./worker-stream.js";

export type WorkerAgentName = "observer" | "reflector";

export interface WorkerRunBaseArgs {
	model: Model<Api>;
	apiKey?: string;
	headers?: Record<string, string>;
	env?: Record<string, string>;
	signal?: AbortSignal;
	agentLoop?: typeof agentLoop;
	maxTurns?: number;
	/** Maximum output tokens for the loop (defaults to {@link AGENT_LOOP_MAX_TOKENS}). */
	maxOutputTokens?: number;
	thinkingLevel?: ModelThinkingLevel;
	modelRegistry?: StreamableModelRegistry;
	streamSimple?: WorkerStreamSimple;
}

export type WorkerStreamFailure = {
	stopReason: string;
	errorMessage?: string;
};

export class WorkerStreamError extends Error {
	readonly stopReason: string;
	constructor(agentName: WorkerAgentName, stopReason: string, errorMessage?: string) {
		super(`${agentName} stream ended with stopReason "${stopReason}"${errorMessage ? `: ${errorMessage}` : ""}`);
		this.name = "WorkerStreamError";
		this.stopReason = stopReason;
	}
}

export type WorkerLoopOutcome = {
	streamError?: WorkerStreamFailure;
	truncatedByTurnLimit: boolean;
};

export function joinOrEmpty(items: string[]): string {
	return items.length ? items.join("\n") : "(none yet)";
}

export function pluralize(count: number, singular: string): string {
	return count === 1 ? singular : `${singular}s`;
}

function indexFirstAppearance(allowedIds: readonly string[]): Map<string, number> {
	const allowedOrder = new Map<string, number>();
	for (let i = 0; i < allowedIds.length; i++) {
		if (!allowedOrder.has(allowedIds[i])) allowedOrder.set(allowedIds[i], i);
	}
	return allowedOrder;
}

export function normalizeAllowedIds(
	ids: readonly string[] | undefined,
	allowedIds: readonly string[],
): string[] | undefined {
	if (!ids || ids.length === 0) return undefined;
	const allowedOrder = indexFirstAppearance(allowedIds);
	const seen = new Set<string>();
	const ordered: Array<{ id: string; order: number }> = [];
	for (const id of ids) {
		const order = allowedOrder.get(id);
		if (order === undefined) return undefined;
		if (seen.has(id)) continue;
		seen.add(id);
		ordered.push({ id, order });
	}
	ordered.sort((a, b) => a.order - b.order);
	return ordered.map((item) => item.id);
}

function positiveMaxTurns(maxTurns: number | undefined): number | undefined {
	return maxTurns && maxTurns > 0 ? maxTurns : undefined;
}

function hasToolCallBlock(message: unknown): boolean {
	const content = (message as { content?: unknown }).content;
	return Array.isArray(content) && content.some((block) => (block as { type?: string })?.type === "toolCall");
}

function createFinishTurnHandler(
	effectiveMaxTurns: number,
	onTruncated: () => void,
): NonNullable<AgentLoopConfig["finishTurn"]> {
	let turnCount = 0;
	return (turn) => {
		if (turn.message.stopReason === "error" || turn.message.stopReason === "aborted") return;
		turnCount++;
		if (turnCount < effectiveMaxTurns) return undefined;
		if (hasToolCallBlock(turn.message)) onTruncated();
		return { action: "end" };
	};
}

function buildWorkerLoopConfig(args: WorkerRunBaseArgs, onTruncated: () => void): AgentLoopConfig {
	const reasoning = (args.model as { reasoning?: unknown }).reasoning;
	const thinkingLevel = args.thinkingLevel ?? "low";
	const effectiveMaxTurns = positiveMaxTurns(args.maxTurns);
	return {
		model: args.model,
		apiKey: args.apiKey,
		headers: args.headers,
		env: args.env,
		maxTokens: boundedMaxTokens(args.model, args.maxOutputTokens ?? AGENT_LOOP_MAX_TOKENS),
		convertToLlm: (msgs) => msgs as Message[],
		toolExecution: "sequential",
		...(reasoning && thinkingLevel !== "off" ? { reasoning: thinkingLevel } : {}),
		...(effectiveMaxTurns !== undefined ? { finishTurn: createFinishTurnHandler(effectiveMaxTurns, onTruncated) } : {}),
	};
}

function extractStreamFailure(event: unknown): WorkerStreamFailure | undefined {
	const message = (event as { message?: { role?: string; stopReason?: string; errorMessage?: string } }).message;
	if (message?.role !== "assistant") return undefined;
	if (message.stopReason !== "error" && message.stopReason !== "aborted") return undefined;
	return { stopReason: message.stopReason, errorMessage: message.errorMessage };
}

export async function runWorkerLoop(options: {
	agentName: WorkerAgentName;
	systemPrompt: string;
	userText: string;
	tool?: AgentTool;
	tools?: AgentTool[];
	args: WorkerRunBaseArgs;
}): Promise<WorkerLoopOutcome> {
	const { agentName, systemPrompt, userText, tool, tools, args } = options;
	const resolvedTools = tools ?? (tool ? [tool] : []);
	const prompts: Message[] = [{ role: "user", content: [{ type: "text", text: userText }], timestamp: Date.now() }];
	const context: AgentContext = {
		messages: [{ role: "system", content: systemPrompt, timestamp: Date.now() }],
		tools: resolvedTools,
	};
	let truncatedByTurnLimit = false;
	const config = buildWorkerLoopConfig(args, () => {
		truncatedByTurnLimit = true;
	});
	const loop = args.agentLoop ?? agentLoop;
	const stream = loop(
		prompts,
		context,
		config,
		args.signal,
		resolveWorkerStreamSimple(args.model, args.modelRegistry, args.streamSimple),
	);
	let streamError: WorkerStreamFailure | undefined;
	for await (const event of stream) {
		logAgentStreamError(agentName, event);
		const failure = extractStreamFailure(event);
		if (failure) streamError = failure;
	}
	await stream.result();
	return { streamError, truncatedByTurnLimit };
}
