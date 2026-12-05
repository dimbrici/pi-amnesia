import { isAmnesiaText } from "../evict/markers.js";
import { hasSignedBlock, isSignedBlock, turnStartIndex } from "./guard.js";
import { REASONING_TRIMMED } from "./trim.js";

type Block = { type?: unknown; text?: unknown };
type Message = { role?: unknown; content?: unknown };

function carriesMarker(message: Message): boolean {
	return message?.role === "toolResult" && Array.isArray(message.content) && (message.content as Block[]).some((block) => isAmnesiaText(block?.text));
}

/**
 * Anthropic signs a thinking block over everything before it. An eviction marker is persisted,
 * so pi hands this hook messages that already differ from what the model saw when it signed:
 * the guard's own drop (which compares against the incoming list) cannot see that change. For
 * every finished-turn assistant message after the first marker, signed and redacted thinking is
 * removed. The current turn is never touched. The result depends only on the messages, so the
 * same history always gives the same request and the prompt cache holds.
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
