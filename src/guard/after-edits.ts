import { isAmnesiaText } from "../evict/markers.js";

const SIGNING_APIS = new Set(["anthropic-messages", "bedrock-converse-stream"]);
export const REASONING_TRIMMED = "[earlier reasoning trimmed to fit the request size limit]";

type Block = { type?: unknown; text?: unknown; thinkingSignature?: unknown; signature?: unknown };
type Message = { role?: unknown; api?: unknown; content?: unknown };

function isSignedBlock(block: Block | undefined, message: Message | undefined): boolean {
	return (
		block?.type === "redacted_thinking" ||
		(block?.type === "thinking" &&
			typeof message?.api === "string" &&
			SIGNING_APIS.has(message.api) &&
			Boolean(block.thinkingSignature || block.signature))
	);
}

function hasSignedBlock(message: Message | undefined): boolean {
	return (
		message?.role === "assistant" &&
		Array.isArray(message.content) &&
		(message.content as Block[]).some((block) => isSignedBlock(block, message))
	);
}

function isTurnStart(messages: readonly Message[], index: number): boolean {
	return (
		messages[index]?.role !== "assistant" &&
		messages[index]?.role !== "toolResult" &&
		(index === 0 || messages[index - 1]?.role !== "toolResult")
	);
}

function turnStartIndex(messages: readonly Message[]): number {
	for (let i = messages.length - 1; i >= 0; i--) {
		if (isTurnStart(messages, i)) return i;
	}
	return -1;
}

function carriesMarker(message: Message): boolean {
	return (
		message?.role === "toolResult" &&
		Array.isArray(message.content) &&
		(message.content as Block[]).some((block) => isAmnesiaText(block?.text))
	);
}

/**
 * Anthropic signs a thinking block over everything before it. A legacy persisted
 * eviction marker changes bytes that preceded later signed thinking blocks. For
 * every finished-turn assistant message after the first marker, remove signed and
 * redacted thinking while leaving the current turn untouched.
 */
export function dropSignedThinkingAfterMarkers<T extends Message>(messages: T[]): T[] {
	const first = messages.findIndex(carriesMarker);
	if (first === -1) return messages;
	const turnStart = turnStartIndex(messages);
	let changed = false;
	const out = messages.map((message, i) => {
		if (i <= first || i > turnStart || !hasSignedBlock(message)) return message;
		let content = (message.content as Block[]).filter((block) => !isSignedBlock(block, message));
		if (content.length === 0) content = [{ type: "text", text: REASONING_TRIMMED }];
		changed = true;
		return { ...message, content };
	});
	return changed ? out : messages;
}
