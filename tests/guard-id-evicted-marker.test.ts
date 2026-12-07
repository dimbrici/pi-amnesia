import { describe, expect, it } from "vitest";

import { buildMarker } from "../src/evict/markers.js";
import { guard } from "../src/guard/guard.js";
import { Store } from "../src/guard/store.js";
import type { Entry } from "../src/session-ledger/index.js";
import { recallText } from "../src/tools/recall-text.js";
import { observation } from "./fixtures/session.js";

describe("BUG: a guard id for a collapsed eviction marker cannot be recalled after a reload", () => {
	it("resolves the 10-char id from the session file when the in-memory store is empty", () => {
		const marker = buildMarker(
			{ entryId: "1a2b3c4d", toolName: "read", lines: 900, chars: 40_000 },
			[observation("aaaaaaaaaaaa", { content: "src/runtime.ts resolveModel accepts headers-only auth ".repeat(4) })],
			new Set(),
		);
		// What pi hands the context hook: the evicted tool result already carries the marker (context_edit applied).
		const messages: any[] = [
			{ role: "user", content: [{ type: "text", text: "read it" }] },
			{
				role: "assistant",
				content: [{ type: "toolCall", id: "c1", name: "read", arguments: { path: "src/runtime.ts" } }],
			},
			{ role: "toolResult", toolCallId: "c1", toolName: "read", content: [{ type: "text", text: marker }] },
			{ role: "assistant", content: [{ type: "text", text: "noted " + "z".repeat(4000) }] },
			...Array.from({ length: 8 }, (_, i) => ({
				role: "user",
				content: [{ type: "text", text: `turn ${i} ` + "q".repeat(3000) }],
			})),
		];
		const sessionStore = new Store();
		const { messages: out } = guard(messages, { target: 20_000, store: sessionStore }) as any;
		const shown = out[2].content[0].text as string;
		const match = /recall id=([a-f0-9]{10})\]/.exec(shown);
		expect(match, `guard left the marker as: ${shown.slice(0, 120)}`).not.toBeNull();
		// The 8-char entry id the marker named is gone from what the model sees.
		expect(shown).not.toContain("1a2b3c4d");

		// The session file as pi stores it: raw tool result plus the context_edit holding the marker.
		const entries = [
			{ type: "message", id: "aaaa0001", message: messages[0] },
			{ type: "message", id: "aaaa0002", message: messages[1] },
			{
				type: "message",
				id: "1a2b3c4d",
				message: { ...messages[2], content: [{ type: "text", text: "RAW FILE ".repeat(4000) }] },
			},
			{
				type: "context_edit",
				id: "aaaa0003",
				targetId: "1a2b3c4d",
				replacement: { content: [{ type: "text", text: marker }] },
			},
		] as unknown as Entry[];

		// After a reload the guard store is new and empty.
		const recalled = recallText({ id: match![1] }, entries, new Store());
		expect(recalled).toContain("recall id=1a2b3c4d");
	});
});
