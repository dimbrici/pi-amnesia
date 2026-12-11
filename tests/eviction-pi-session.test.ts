import { SessionManager } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";

import { planEvictions } from "../src/evict/plan.js";
import { Store } from "../src/guard/store.js";
import type { Entry } from "../src/session-ledger/index.js";
import { recallText } from "../src/tools/recall-text.js";

/**
 * Runs eviction against pi's own SessionManager, so the context_edit drafts are checked by the real
 * projection: the marker reaches the model, tool calls keep their results, and the session file
 * still holds the original for recall.
 */
describe("eviction on a real pi session", () => {
	function buildSession() {
		const sm = SessionManager.inMemory("/tmp/pi-amnesia-test");
		const output = Array.from({ length: 300 }, (_, i) => `${i + 1}: export const value${i} = compute(${i});`).join(
			"\n",
		);
		sm.appendMessage({ role: "user", content: [{ type: "text", text: "read the module" }], timestamp: 1 } as never);
		sm.appendMessage({
			role: "assistant",
			content: [{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "mod.ts" } }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "test",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "toolUse",
			timestamp: 2,
		} as never);
		const toolResultId = sm.appendMessage({
			role: "toolResult",
			toolCallId: "call-1",
			toolName: "read",
			content: [{ type: "text", text: output }],
			isError: false,
			timestamp: 3,
		} as never);
		sm.appendCustomEntry("amnesia.observations.recorded", {
			observations: [
				{
					id: "abcabcabcabc",
					content: "mod.ts exports 300 value constants built by compute()",
					timestamp: "2026-12-05 03:00",
					relevance: "medium",
					sourceEntryIds: [toolResultId],
					tokenCount: 12,
				},
			],
			coversUpToId: toolResultId,
		});
		sm.appendMessage({ role: "user", content: [{ type: "text", text: "next task" }], timestamp: 4 } as never);
		return { sm, toolResultId, output };
	}

	it("applies the drafts through pi's projection and keeps the original for recall", () => {
		const { sm, toolResultId, output } = buildSession();
		const plan = planEvictions(sm.getBranch() as unknown as Entry[], {
			aboveTokens: 100,
			targetTokens: 50,
			minTokens: 100,
			protectTurns: 1,
		});
		expect(plan.drafts.map((d) => d.targetId)).toEqual([toolResultId]);
		for (const draft of plan.drafts) sm.appendContextEdit(draft.targetId, draft.replacement);

		const messages = sm.buildSessionProjection().messages as Array<{
			role: string;
			content: Array<{ type: string; text?: string; id?: string }>;
			toolCallId?: string;
		}>;
		const toolResult = messages.find((m) => m.role === "toolResult");
		expect(toolResult?.toolCallId).toBe("call-1");
		expect(toolResult?.content[0].text).toContain(`recall id=${toolResultId}`);
		expect(toolResult?.content[0].text).toContain("mod.ts exports 300 value constants");
		const assistant = messages.find((m) => m.role === "assistant");
		expect(assistant?.content.some((b) => b.type === "toolCall" && b.id === "call-1")).toBe(true);

		const entries = sm.getBranch() as unknown as Entry[];
		expect(recallText({ id: toolResultId, lines: "300" }, entries, new Store())).toBe(
			"L300: 300: export const value299 = compute(299);",
		);
		expect(recallText({ id: toolResultId }, entries, new Store())).toBe(output);
	});

	it("plans nothing new once every evictable entry is edited", () => {
		const { sm } = buildSession();
		const options = { aboveTokens: 100, targetTokens: 50, minTokens: 100, protectTurns: 1 };
		for (const draft of planEvictions(sm.getBranch() as unknown as Entry[], options).drafts)
			sm.appendContextEdit(draft.targetId, draft.replacement);
		expect(planEvictions(sm.getBranch() as unknown as Entry[], options).drafts).toEqual([]);
	});
});
