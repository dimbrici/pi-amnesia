import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { dropSignedThinkingAfterMarkers } from "../guard/after-edits.js";

/**
 * Strips Anthropic signed/redacted thinking blocks invalidated by legacy persisted
 * `context_edit` eviction markers on outgoing provider requests.
 */
export function registerGuardHook(pi: ExtensionAPI): void {
	pi.on("context", (event) => {
		const incoming = event.messages;
		const cleaned = dropSignedThinkingAfterMarkers(incoming);
		return cleaned === incoming ? undefined : { messages: cleaned };
	});
}
