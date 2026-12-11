import { describe, expect, it } from "vitest";

import {
	type RenderableEntry,
	renderRecallSourceEntry,
	serializeBranchEntries,
	serializeConversation,
} from "../src/serialize.js";

const TS = "2026-05-02T10:00:00.000Z";

/** Replaces the local-time stamp so the rendered text can be compared exactly in any timezone. */
function untimed(text: string | null): string | null {
	return text?.replace(/ @ [^\]]*\]/, " @ <time>]") ?? null;
}

function message(id: string, msg: Record<string, unknown>): RenderableEntry {
	return { type: "message", id, timestamp: TS, message: msg };
}

describe("renderRecallSourceEntry", () => {
	it("renders a user message with its timestamp and text", () => {
		const entry = message("u1", { role: "user", content: [{ type: "text", text: "I like tea." }] });

		expect(untimed(renderRecallSourceEntry(entry))).toBe("[User @ <time>]: I like tea.");
	});

	it("falls back to 'Unknown time' when neither the message nor the entry carries a timestamp", () => {
		const entry: RenderableEntry = {
			type: "message",
			id: "u1",
			message: { role: "user", content: [{ type: "text", text: "hi" }] },
		};

		expect(renderRecallSourceEntry(entry)).toBe("[User @ Unknown time]: hi");
	});

	it("replaces non-text and non-object user blocks with a placeholder", () => {
		const entry = message("u1", {
			role: "user",
			content: [{ type: "text", text: "look" }, { type: "image", data: "AAAA" }, null],
		});

		expect(untimed(renderRecallSourceEntry(entry))).toBe(
			"[User @ <time>]: look\n[non-text content omitted]\n[non-text content omitted]",
		);
	});

	it("renders assistant thinking, tool calls and text in order, and drops redacted thinking", () => {
		const entry = message("a1", {
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "plan it" },
				{ type: "toolCall", name: "read", arguments: { path: "a.ts" } },
				{ type: "thinking", thinking: "hidden", redacted: true },
				{ type: "thinking" },
				{ type: "text", text: "done" },
			],
		});

		expect(untimed(renderRecallSourceEntry(entry))).toBe(
			'[Assistant @ <time>]: [thinking: plan it]\n[read({"path":"a.ts"})]\n[non-text content omitted]\ndone',
		);
	});

	it("omits an assistant message whose only content is redacted thinking", () => {
		const entry = message("a1", { role: "assistant", content: [{ type: "thinking", thinking: "x", redacted: true }] });

		expect(renderRecallSourceEntry(entry)).toBeNull();
	});

	it("renders a tool result under its tool name", () => {
		const entry = message("t1", {
			role: "toolResult",
			toolName: "read",
			content: [{ type: "text", text: "file body" }],
		});

		expect(untimed(renderRecallSourceEntry(entry))).toBe("[Tool result: read @ <time>]: file body");
	});

	it("renders a bash execution with its command, output and exit status", () => {
		const ok = message("b1", { role: "bashExecution", command: "git status", output: "clean", exitCode: 0 });
		const failed = message("b2", {
			role: "bashExecution",
			command: "npm test",
			output: "3 failed",
			exitCode: 2,
			truncated: true,
		});

		expect(untimed(renderRecallSourceEntry(ok))).toBe("[User bash @ <time>]: Ran `git status`\n```\nclean\n```");
		expect(untimed(renderRecallSourceEntry(failed))).toBe(
			"[User bash @ <time>]: Ran `npm test`\n```\n3 failed\n```\n\nCommand exited with code 2\n\n[output truncated]",
		);
	});

	it("says when a bash command was cancelled, had no output, or was excluded from context", () => {
		const cancelled = message("b1", {
			role: "bashExecution",
			command: "sleep 9",
			output: "",
			cancelled: true,
			exitCode: null,
		});
		const excluded = message("b2", {
			role: "bashExecution",
			command: "pwd",
			output: "/x",
			exitCode: 0,
			excludeFromContext: true,
		});

		expect(untimed(renderRecallSourceEntry(cancelled))).toBe(
			"[User bash @ <time>]: Ran `sleep 9`\n(no output)\n\n(command cancelled)",
		);
		expect(untimed(renderRecallSourceEntry(excluded))).toBe(
			"[User bash (excluded from context) @ <time>]: Ran `pwd`\n```\n/x\n```",
		);
	});

	it("renders custom messages with and without a custom type", () => {
		const typed: RenderableEntry = {
			type: "custom_message",
			id: "c1",
			timestamp: TS,
			customType: "note",
			content: "remember this",
		};
		const untyped: RenderableEntry = {
			type: "custom_message",
			id: "c2",
			timestamp: TS,
			content: [{ type: "text", text: "relay body" }],
		};

		expect(untimed(renderRecallSourceEntry(typed))).toBe("[Custom message (note) @ <time>]: remember this");
		expect(untimed(renderRecallSourceEntry(untyped))).toBe("[Custom message @ <time>]: relay body");
	});

	it("renders branch summaries and skips unknown or malformed entries", () => {
		const summary: RenderableEntry = { type: "branch_summary", id: "s1", timestamp: TS, summary: "Earlier work." };

		expect(untimed(renderRecallSourceEntry(summary))).toBe("[Branch summary @ <time>]: Earlier work.");
		expect(renderRecallSourceEntry({ type: "branch_summary", id: "s2", timestamp: TS, summary: 3 })).toBeNull();
		expect(renderRecallSourceEntry({ type: "message", id: "m1", timestamp: TS })).toBeNull();
		expect(renderRecallSourceEntry({ type: "model_change", id: "x1", timestamp: TS })).toBeNull();
	});
});

describe("serializeBranchEntries", () => {
	it("joins the blocks of user, custom, and summary entries and skips the rest", () => {
		const entries: RenderableEntry[] = [
			message("u1", { role: "user", content: [{ type: "text", text: "I like tea." }] }),
			message("a-empty", { role: "assistant", content: [{ type: "thinking", thinking: "x", redacted: true }] }),
			{ type: "message", id: "no-message", timestamp: TS },
			{
				type: "custom_message",
				id: "c1",
				timestamp: TS,
				customType: "relay",
				content: [{ type: "text", text: "a" }, { type: "image" }],
			},
			{ type: "custom_message", id: "c2", timestamp: TS, content: 42 },
			{ type: "branch_summary", id: "s1", timestamp: TS, summary: "Earlier work." },
			{ type: "branch_summary", id: "s2", timestamp: TS, summary: { text: "not a string" } },
			{ type: "compaction", id: "cmp", timestamp: TS, summary: "compacted" },
		];

		const text = serializeBranchEntries(entries).replace(/ @ [^\]]*\]/g, " @ <time>]");

		expect(text).toBe(
			"[User @ <time>]: I like tea.\n\n[Custom (relay) @ <time>]: a\n\n[Custom @ <time>]: \n\n[Branch summary @ <time>]: Earlier work.",
		);
	});

	it("serializes a single user entry the same way the conversation serializer does", () => {
		const entry = message("u1", { role: "user", content: [{ type: "text", text: "hello" }] });

		expect(serializeBranchEntries([entry])).toBe(serializeConversation([entry.message as never]));
	});
});

describe("serializeConversation bash entries", () => {
	it("leaves out bash runs the user excluded from context", () => {
		const excluded = { role: "bashExecution", command: "pwd", output: "/x", exitCode: 0, excludeFromContext: true };
		const kept = { role: "bashExecution", command: "ls", output: "a.ts", exitCode: 0, timestamp: 1_746_180_000_000 };

		expect(serializeConversation([excluded as never])).toBe("");
		expect(serializeConversation([excluded as never, kept as never]).replace(/ @ [^\]]*\]/, " @ <time>]")).toBe(
			"[User bash @ <time>]: Ran `ls`\n```\na.ts\n```",
		);
	});
});
