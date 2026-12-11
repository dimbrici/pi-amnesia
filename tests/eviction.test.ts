import { describe, expect, it, vi } from "vitest";

import {
	editedEntryTokens,
	latestEdits,
	observedContextTokensSinceLastCompaction,
	originalTextOf,
	toolOutputOf,
} from "../src/evict/edits.js";
import { AMNESIA_PREFIX, buildMarker, quotedObservationIds } from "../src/evict/markers.js";
import { type EvictionOptions, planEvictions } from "../src/evict/plan.js";
import { dropSignedThinkingAfterMarkers } from "../src/guard/after-edits.js";
import { hashId, Store } from "../src/guard/store.js";
import { registerEvictionHook } from "../src/hooks/eviction-hook.js";
import { registerGuardHook } from "../src/hooks/guard-hook.js";
import { Runtime } from "../src/runtime.js";
import type { Entry } from "../src/session-ledger/index.js";
import { recallText } from "../src/tools/recall-text.js";
import { compactionEntry, observation, observationsRecordedEntry, type TestEntry } from "./fixtures/session.js";

const TS = "2026-12-05T02:00:00.000Z";

function user(id: string, text = "do the thing"): TestEntry {
	return {
		type: "message",
		id,
		parentId: null,
		timestamp: TS,
		message: { role: "user", content: [{ type: "text", text }] },
	};
}

function assistant(id: string, callId: string): TestEntry {
	return {
		type: "message",
		id,
		parentId: null,
		timestamp: TS,
		message: {
			role: "assistant",
			content: [{ type: "toolCall", id: callId, name: "read", arguments: { path: "x.ts" } }],
		},
	};
}

/** A tool result of about chars/4 tokens, with numbered lines so recall by lines can be checked. */
function toolResult(id: string, chars: number, toolName = "read"): TestEntry {
	const line = "const value = compute(input); // padding text\n";
	const lines = Array.from({ length: Math.ceil(chars / line.length) }, (_, i) => `${i + 1}: ${line}`).join("");
	return {
		type: "message",
		id,
		parentId: null,
		timestamp: TS,
		message: {
			role: "toolResult",
			toolCallId: `call-${id}`,
			toolName,
			content: [{ type: "text", text: lines }],
			isError: false,
		},
	};
}

function contextEdit(
	id: string,
	targetId: string,
	text: string | null,
): TestEntry & { targetId: string; replacement: unknown } {
	return {
		type: "context_edit",
		id,
		parentId: null,
		timestamp: TS,
		targetId,
		replacement: text === null ? null : { content: [{ type: "text", text }] },
	};
}

const options: EvictionOptions = { aboveTokens: 8_000, targetTokens: 6_000, minTokens: 500, protectTurns: 1 };

/** Three old observed tool results (~2.5k tokens each), then an unobserved one in the newest turn. */
function session(): Entry[] {
	return [
		user("aaaa0001"),
		assistant("aaaa0002", "c1"),
		toolResult("aaaa0003", 10_000),
		assistant("aaaa0004", "c2"),
		toolResult("aaaa0005", 10_000, "bash"),
		assistant("aaaa0006", "c3"),
		toolResult("aaaa0007", 10_000),
		observationsRecordedEntry("om-1", {
			observations: [
				observation("111111111111", {
					content: "x.ts exports compute(); it throws on empty input",
					sourceEntryIds: ["aaaa0003"],
				}),
				observation("222222222222", {
					content: "npm test: 3 failures in parser.test.ts",
					sourceEntryIds: ["aaaa0005"],
				}),
			],
			coversUpToId: "aaaa0007",
		}),
		user("aaaa0008", "now fix it"),
		assistant("aaaa0009", "c4"),
		toolResult("aaaa0010", 10_000),
	] as Entry[];
}

describe("planEvictions", () => {
	it("does nothing under the high watermark", () => {
		const plan = planEvictions(session(), { ...options, aboveTokens: 1_000_000 });
		expect(plan.drafts).toEqual([]);
		expect(plan.reason).toBe("under-watermark");
	});

	it("evicts the oldest observed tool results first, down to the low watermark", () => {
		const plan = planEvictions(session(), options);
		expect(plan.drafts.map((d) => d.targetId)).toEqual(["aaaa0003", "aaaa0005"]);
		expect(plan.afterTokens).toBeLessThanOrEqual(options.targetTokens);
		expect(plan.beforeTokens).toBeGreaterThan(options.aboveTokens);
	});

	it("puts the recall id and the covering observations in the marker", () => {
		const [first] = planEvictions(session(), options).drafts;
		const text = first.replacement.content[0].text;
		expect(text.startsWith(AMNESIA_PREFIX)).toBe(true);
		expect(text).toContain("recall id=aaaa0003");
		expect(text).toContain("- [111111111111] x.ts exports compute(); it throws on empty input");
	});

	it("never evicts unobserved output or the protected newest turn", () => {
		const plan = planEvictions(session(), { ...options, targetTokens: 0 });
		const targets = plan.drafts.map((d) => d.targetId);
		expect(targets).not.toContain("aaaa0010");
		expect(targets).toEqual(["aaaa0003", "aaaa0005", "aaaa0007"]);
	});

	it("only evicts tool results, never assistant or user entries", () => {
		const plan = planEvictions(session(), { ...options, targetTokens: 0, minTokens: 0 });
		const roles = plan.drafts.map(
			(d) => (session().find((e) => e.id === d.targetId)?.message as { role: string } | undefined)?.role,
		);
		expect(new Set(roles)).toEqual(new Set(["toolResult"]));
	});

	it("says when output observed with no observation is evicted", () => {
		const plan = planEvictions(session(), { ...options, targetTokens: 0 });
		const third = plan.drafts.find((d) => d.targetId === "aaaa0007");
		expect(third?.replacement.content[0].text).toContain("No observation recorded for this output");
	});

	it("leaves entries an edit already targets alone and counts them at their edited size", () => {
		const entries = session();
		const marker = buildMarker({ entryId: "aaaa0003", toolName: "read", lines: 200, chars: 10_000 }, [], new Set());
		entries.splice(8, 0, contextEdit("edit-1", "aaaa0003", marker) as Entry);
		const plan = planEvictions(entries, { ...options, targetTokens: 0 });
		expect(plan.drafts.map((d) => d.targetId)).toEqual(["aaaa0005", "aaaa0007"]);
	});

	it("references an observation already quoted by an earlier marker instead of repeating it", () => {
		const entries = session();
		const shared = observation("333333333333", {
			content: "both reads show the same module",
			sourceEntryIds: ["aaaa0003", "aaaa0007"],
		});
		entries[7] = observationsRecordedEntry("om-1", { observations: [shared], coversUpToId: "aaaa0007" }) as Entry;
		const plan = planEvictions(entries, { ...options, targetTokens: 0 });
		const texts = plan.drafts.map((d) => d.replacement.content[0].text);
		expect(texts[0]).toContain("- [333333333333] both reads show the same module");
		const last = texts[texts.length - 1];
		expect(last).toContain("Also covered by: 333333333333");
		expect(quotedObservationIds(last)).toEqual([]);
	});

	it("counts observations an earlier edit quotes as already covered, and only the quoted text counts", () => {
		const shared = observation("333333333333", {
			content: "both reads show the same module",
			sourceEntryIds: ["aaaa0003", "aaaa0007"],
		});
		const withSharedObservation = (edit: TestEntry) => {
			const entries = session();
			entries[7] = observationsRecordedEntry("om-1", { observations: [shared], coversUpToId: "aaaa0007" }) as Entry;
			entries.push(edit as Entry);
			return planEvictions(entries, { ...options, targetTokens: 0 }).drafts;
		};

		const quotedAsPlainString = withSharedObservation({
			...contextEdit("edit-s", "aaaa0001", null),
			replacement: { content: "- [333333333333] both reads show the same module" },
		} as TestEntry);
		expect(quotedAsPlainString[0].replacement.content[0].text).toContain("Also covered by: 333333333333");

		const quotedNowhere = withSharedObservation({
			...contextEdit("edit-b", "aaaa0001", null),
			replacement: { content: [{ type: "image", data: "AAAA" }, null] },
		} as TestEntry);
		expect(quotedNowhere[0].replacement.content[0].text).toContain("- [333333333333] both reads show the same module");
		expect(quotedNowhere.at(-1)?.replacement.content[0].text).toContain("Also covered by: 333333333333");
	});

	it("ignores entries before the last compaction's kept boundary", () => {
		const entries = session();
		entries.push(compactionEntry("comp-1", { firstKeptEntryId: "aaaa0008" }) as Entry);
		const plan = planEvictions(entries, { ...options, aboveTokens: 0, targetTokens: 0 });
		expect(plan.drafts).toEqual([]);
	});

	it("is deterministic: the same branch gives the same drafts", () => {
		expect(planEvictions(session(), options)).toEqual(planEvictions(session(), options));
	});
});

describe("edited token accounting", () => {
	it("counts an edited entry at its replacement size and an omitted one as zero", () => {
		const entries = [
			toolResult("bbbb0001", 8_000),
			contextEdit("e1", "bbbb0001", "[amnesia x]"),
			toolResult("bbbb0002", 8_000),
			contextEdit("e2", "bbbb0002", null),
		] as Entry[];
		const edits = latestEdits(entries);
		expect(editedEntryTokens(entries[0], edits)).toBeLessThan(10);
		expect(editedEntryTokens(entries[2], edits)).toBe(0);
	});

	it("lets the latest edit for a target win", () => {
		const entries = [contextEdit("e1", "t", "first"), contextEdit("e2", "t", "second")] as Entry[];
		expect(latestEdits(entries).get("t")).toEqual({ content: [{ type: "text", text: "second" }] });
	});

	it("drops evicted output from the compaction trigger's count", () => {
		const entries = session();
		const before = observedContextTokensSinceLastCompaction(entries);
		const plan = planEvictions(entries, options);
		const after = observedContextTokensSinceLastCompaction([
			...entries,
			...plan.drafts.map((d, i) => ({ ...d, id: `ed${i}`, parentId: null, timestamp: TS })),
		] as Entry[]);
		expect(after).toBeLessThan(before - 4_000);
	});
});

describe("tool output and original text of an entry", () => {
	const entry = (message: unknown, extra: Record<string, unknown> = {}) =>
		({ type: "message", id: "e1", parentId: null, timestamp: TS, message, ...extra }) as unknown as Entry;

	it("reads a tool result's text blocks under its tool name, skipping non-text blocks", () => {
		const result = entry({
			role: "toolResult",
			toolName: "read",
			content: [
				{ type: "text", text: "first" },
				{ type: "image", data: "AAAA" },
				{ type: "text", text: "second" },
			],
		});

		expect(toolOutputOf(result)).toEqual({ toolName: "read", text: "first\nsecond" });
		expect(originalTextOf(result)).toBe("first\nsecond");
	});

	it("names a tool result without a tool name 'tool' and reads a plain string body", () => {
		expect(toolOutputOf(entry({ role: "toolResult", content: "plain body" }))).toEqual({
			toolName: "tool",
			text: "plain body",
		});
	});

	it("gives a tool result with no text content an empty text", () => {
		expect(toolOutputOf(entry({ role: "toolResult", toolName: "read" }))).toEqual({ toolName: "read", text: "" });
	});

	it("reads a user bash run's output, and nothing when it has none", () => {
		expect(toolOutputOf(entry({ role: "bashExecution", command: "ls", output: "a.ts" }))).toEqual({
			toolName: "bash",
			text: "a.ts",
		});
		expect(toolOutputOf(entry({ role: "bashExecution", command: "ls" }))).toBeUndefined();
		expect(originalTextOf(entry({ role: "bashExecution", command: "ls" }))).toBe("");
	});

	it("has no tool output for other roles, custom messages, or non-message entries", () => {
		expect(toolOutputOf(entry({ role: "user", content: "hi" }))).toBeUndefined();
		expect(toolOutputOf(entry("not an object"))).toBeUndefined();
		expect(
			toolOutputOf({
				type: "custom_message",
				id: "c",
				parentId: null,
				timestamp: TS,
				content: "x",
			} as unknown as Entry),
		).toBeUndefined();
	});

	it("returns the text of a user or assistant message for recall by entry id", () => {
		expect(originalTextOf(entry({ role: "user", content: [{ type: "text", text: "do the thing" }] }))).toBe(
			"do the thing",
		);
		expect(
			originalTextOf(
				entry({
					role: "assistant",
					content: [
						{ type: "text", text: "on it" },
						{ type: "toolCall", name: "read" },
					],
				}),
			),
		).toBe("on it");
	});

	it("returns the content of a custom message, string or blocks", () => {
		const custom = (content: unknown) =>
			({ type: "custom_message", id: "c", parentId: null, timestamp: TS, content }) as unknown as Entry;

		expect(originalTextOf(custom("relay text"))).toBe("relay text");
		expect(originalTextOf(custom([{ type: "text", text: "block text" }]))).toBe("block text");
	});

	it("has no original text for compactions and other entry types", () => {
		expect(
			originalTextOf({
				type: "compaction",
				id: "cmp",
				parentId: null,
				timestamp: TS,
				summary: "s",
			} as unknown as Entry),
		).toBeUndefined();
	});
});

describe("dropSignedThinkingAfterMarkers", () => {
	const signed = { type: "thinking", thinking: "plan", thinkingSignature: "sig" };
	const marked = {
		role: "toolResult",
		toolCallId: "c1",
		toolName: "read",
		content: [{ type: "text", text: `${AMNESIA_PREFIX}read output evicted]` }],
	};

	it("strips signed thinking from finished turns after the first marker, never the current turn", () => {
		const messages = [
			{ role: "user", content: "q1" },
			{
				role: "assistant",
				api: "anthropic-messages",
				content: [signed, { type: "toolCall", id: "c1", name: "read", arguments: {} }],
			},
			marked,
			{ role: "assistant", api: "anthropic-messages", content: [signed, { type: "text", text: "done" }] },
			{ role: "user", content: "q2" },
			{ role: "assistant", api: "anthropic-messages", content: [signed, { type: "text", text: "current" }] },
		];
		const out = dropSignedThinkingAfterMarkers(messages);
		expect(out[1]).toBe(messages[1]);
		expect(out[3].content).toEqual([{ type: "text", text: "done" }]);
		expect(out[5]).toBe(messages[5]);
	});

	it("returns the same list when no marker is present", () => {
		const messages = [
			{ role: "user", content: "q" },
			{ role: "assistant", api: "anthropic-messages", content: [signed] },
		];
		expect(dropSignedThinkingAfterMarkers(messages)).toBe(messages);
	});
});

describe("recallText", () => {
	it("returns an evicted entry's original output by entry id, with lines and grep", () => {
		const entries = session();
		expect(recallText({ id: "aaaa0003", lines: "2-3" }, entries, new Store())).toMatch(/^L2: 2: const value/);
		expect(recallText({ id: "id=AAAA0003", grep: "^150:" }, entries, new Store())).toContain("150: const value");
	});

	it("resolves a guard id from the session after the store forgot it", () => {
		const text = `RELAYTOKEN ${"relay body ".repeat(40)}`;
		const entries = [
			{ type: "custom_message", id: "r1", parentId: null, timestamp: TS, customType: "relay", content: text },
		] as Entry[];
		expect(recallText({ id: hashId(text) }, entries, new Store())).toContain("RELAYTOKEN");
	});

	it("resolves guard ids in array relays and in compaction and branch summaries", () => {
		const relay = `ARRAYTOKEN ${"relay body ".repeat(40)}`;
		const comp = `COMPTOKEN ${"c".repeat(300)}`;
		const branch = `BRANCHTOKEN ${"b".repeat(300)}`;
		const entries = [
			{
				type: "custom_message",
				id: "r1",
				parentId: null,
				timestamp: TS,
				customType: "relay",
				content: [{ type: "text", text: relay }],
			},
			{ type: "compaction", id: "c1", parentId: null, timestamp: TS, summary: comp },
			{ type: "branch_summary", id: "b1", parentId: null, timestamp: TS, summary: branch },
		] as Entry[];
		expect(recallText({ id: hashId(relay) }, entries, new Store())).toContain("ARRAYTOKEN");
		expect(recallText({ id: hashId(comp) }, entries, new Store())).toContain("COMPTOKEN");
		expect(recallText({ id: hashId(branch) }, entries, new Store())).toContain("BRANCHTOKEN");
	});

	it("explains unknown ids", () => {
		expect(recallText({ id: "ffff0000" }, session(), new Store())).toBe(
			"recall: no entry ffff0000 on the current branch",
		);
		expect(recallText({ id: "zz" }, session(), new Store())).toContain("is not a memory id");
	});
});

// biome-ignore lint/suspicious/noExplicitAny: a fake pi hands handlers arbitrary events
type Handler = (event: any, ctx: any) => any;

function fakePi() {
	const handlers = new Map<string, Handler>();
	return { handlers, pi: { on: (name: string, handler: Handler) => handlers.set(name, handler) } };
}

function hook(handlers: Map<string, Handler>, name: string): Handler {
	const handler = handlers.get(name);
	if (!handler) throw new Error(`${name} handler not registered`);
	return handler;
}

function runtimeWith(overrides: Partial<Runtime["config"]> = {}): Runtime {
	const runtime = new Runtime();
	runtime.ensureConfig("/nonexistent-cwd-for-tests");
	Object.assign(runtime.config, {
		evictAboveTokens: 8_000,
		evictTargetTokens: 6_000,
		evictProtectTurns: 1,
		...overrides,
	});
	runtime.ensureConfig = vi.fn();
	return runtime;
}

describe("eviction hook", () => {
	const ctx = () => ({ cwd: "/x", sessionManager: { getBranch: () => session() } });

	it("appends eviction drafts after the drafts other handlers proposed", () => {
		const { pi, handlers } = fakePi();
		registerEvictionHook(pi as never, runtimeWith());
		const other = { type: "custom", customType: "other", data: {} };
		const result = hook(handlers, "agent_before_settle")({ outcome: "completed", entries: [other] }, ctx());
		expect(result.entries[0]).toBe(other);
		expect(result.entries.slice(1).map((d: { targetId: string }) => d.targetId)).toEqual(["aaaa0003", "aaaa0005"]);
		expect(result.continue).toBeUndefined();
	});

	it("does nothing when eviction is off, memory is passive, or the run did not complete", () => {
		for (const [overrides, outcome] of [
			[{ evict: false }, "completed"],
			[{ passive: true }, "completed"],
			[{}, "aborted"],
			[{}, "error"],
		] as const) {
			const { pi, handlers } = fakePi();
			registerEvictionHook(pi as never, runtimeWith(overrides));
			expect(hook(handlers, "agent_before_settle")({ outcome, entries: [] }, ctx())).toBeUndefined();
		}
	});
});

describe("guard hook", () => {
	it("leaves requests alone when the guard is off and no marker is present", () => {
		const { pi, handlers } = fakePi();
		registerGuardHook(pi as never, runtimeWith({ guardTargetChars: 0 }), new Store());
		const messages = [{ role: "user", content: "x".repeat(500_000) }];
		expect(hook(handlers, "context")({ messages }, { cwd: "/x" })).toBeUndefined();
	});

	it("shrinks old tool output when a target is set", () => {
		const { pi, handlers } = fakePi();
		registerGuardHook(pi as never, runtimeWith({ guardTargetChars: 20_000 }), new Store());
		const big = (n: number) => ({
			role: "toolResult",
			toolCallId: `c${n}`,
			toolName: "read",
			content: [{ type: "text", text: "line of code\n".repeat(3_000) }],
		});
		const messages = [
			{ role: "user", content: "q" },
			big(1),
			big(2),
			...Array.from({ length: 6 }, (_, i) => ({ role: "user", content: `tail ${i}` })),
		];
		const result = hook(handlers, "context")({ messages }, { cwd: "/x" });
		expect(JSON.stringify(result.messages).length).toBeLessThan(JSON.stringify(messages).length);
		expect(JSON.stringify(result.messages)).toContain("recall id=");
	});

	it("with the guard off, strips stale signed thinking after an eviction marker and leaves earlier turns as they were", () => {
		const { pi, handlers } = fakePi();
		registerGuardHook(pi as never, runtimeWith({ guardTargetChars: 0 }), new Store());
		const signed = { type: "thinking", thinking: "plan", thinkingSignature: "sig" };
		const marked = {
			role: "toolResult",
			toolCallId: "c1",
			toolName: "read",
			content: [{ type: "text", text: `${AMNESIA_PREFIX}read output evicted]` }],
		};
		const messages = [
			{ role: "user", content: "q1" },
			{
				role: "assistant",
				api: "anthropic-messages",
				content: [signed, { type: "toolCall", id: "c1", name: "read", arguments: {} }],
			},
			marked,
			{ role: "assistant", api: "anthropic-messages", content: [signed, { type: "text", text: "done" }] },
			{ role: "user", content: "q2" },
		];

		const result = hook(handlers, "context")({ messages }, { cwd: "/x" });

		expect(result.messages).toHaveLength(5);
		expect(result.messages[1]).toBe(messages[1]);
		expect(result.messages[3].content).toEqual([{ type: "text", text: "done" }]);
	});

	it("sends the request as it is when it already fits the target", () => {
		const { pi, handlers } = fakePi();
		registerGuardHook(pi as never, runtimeWith({ guardTargetChars: 20_000 }), new Store());
		const messages = [{ role: "user", content: "short question" }];
		expect(hook(handlers, "context")({ messages }, { cwd: "/x" })).toBeUndefined();
	});

	it("sends an over-limit request unchanged when nothing in it can be cut", () => {
		const { pi, handlers } = fakePi();
		registerGuardHook(pi as never, runtimeWith({ guardTargetChars: 20_000 }), new Store());
		const messages = [{ role: "user", content: "x".repeat(500_000) }];
		expect(hook(handlers, "context")({ messages }, { cwd: "/x" })).toBeUndefined();
	});
});
