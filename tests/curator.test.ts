import { describe, expect, it } from "vitest";
import { buildCuratorUserPrompt, CuratorStreamError, runCurator } from "../src/agents/curator/agent.js";
import {
	AMNESIA_WORKING_CONTEXT_UPDATED,
	emptyWorkingContext,
	foldWorkingContext,
	lineIdForContent,
} from "../src/working-context/index.js";
import { reflection } from "./fixtures/session.js";

type FakeTool = {
	execute: (id: string, params: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }>;
};

function fakeAgentLoop(
	handler: (prompts: unknown[], context: { tools: FakeTool[] }, config: unknown) => Promise<void> | void,
	events: unknown[] = [],
): NonNullable<Parameters<typeof runCurator>[0]["agentLoop"]> {
	return ((prompts: unknown[], context: { tools: FakeTool[] }, config: unknown) => ({
		async *[Symbol.asyncIterator]() {
			for (const event of events) yield event;
		},
		result: async () => {
			await handler(prompts, context, config);
			return {};
		},
	})) as never;
}

const FAKE_MODEL = {} as Parameters<typeof runCurator>[0]["model"];

const FIXED_TIMESTAMP = () => "2026-12-12 14:00";

describe("background curator worker (D-26..D-30, D-52)", () => {
	it("includes curator-managed blocks and reflection recall counts in user prompt, omitting notes", () => {
		const noteId = lineIdForContent("notes", "Private scratchpad note");
		const projectId = lineIdForContent("project", "Run npm test before committing.");
		const workingContext = foldWorkingContext([
			{
				type: "custom",
				id: "wc-1",
				customType: AMNESIA_WORKING_CONTEXT_UPDATED,
				data: {
					author: "model",
					edits: [
						{
							kind: "add",
							block: "notes",
							lineId: noteId,
							content: "Private scratchpad note",
							timestamp: "2026-12-12 13:00",
						},
						{
							kind: "add",
							block: "project",
							lineId: projectId,
							content: "Run npm test before committing.",
							timestamp: "2026-12-12 13:00",
						},
					],
				},
			},
		]);
		const r1 = reflection("111111111111", ["aaaaaaaaaaaa"], { content: "Tests run via npm test." });
		const r2 = reflection("222222222222", ["bbbbbbbbbbbb"], { content: "User prefers narrow PRs." });
		const r3 = reflection("333333333333", ["cccccccccccc"], { content: "Recalled once." });
		const prompt = buildCuratorUserPrompt({
			workingContext,
			activeReflections: [r1, r2, r3],
			recallCounts: new Map([
				["111111111111", 3],
				["222222222222", 0],
				["333333333333", 1],
			]),
		});

		expect(prompt).toContain("### project");
		expect(prompt).toContain("### user");
		expect(prompt).toContain("### task");
		expect(prompt).not.toContain("### notes");
		expect(prompt).not.toContain("Private scratchpad note");
		expect(prompt).toContain(`[${projectId}] [model] Run npm test before committing.`);
		expect(prompt).toContain("[111111111111]");
		expect(prompt).toContain("[recalls: 3]");
		expect(prompt).toContain("Recalled once. [recalls: 1]");
		expect(prompt).not.toContain("User prefers narrow PRs. [recalls:");
	});

	it("returns undefined without invoking model when there are no active reflections and no managed lines", async () => {
		let invoked = false;
		const result = await runCurator({
			model: FAKE_MODEL,
			apiKey: "test",
			workingContext: emptyWorkingContext(),
			activeReflections: [],
			agentLoop: fakeAgentLoop(() => {
				invoked = true;
			}),
		});

		expect(result).toBeUndefined();
		expect(invoked).toBe(false);
	});

	it("promotes reflections with valid sourceReflectionId and rejects invented or missing sourceReflectionId", async () => {
		const r1 = reflection("111111111111", ["aaaaaaaaaaaa"], { content: "OAuth providers return headers-only auth." });
		let toolReplyText = "";
		const result = await runCurator({
			model: FAKE_MODEL,
			apiKey: "test",
			workingContext: emptyWorkingContext(),
			activeReflections: [r1],
			timestamp: FIXED_TIMESTAMP,
			agentLoop: fakeAgentLoop(async (_prompts, context) => {
				const tool = context.tools[0];
				const res = await tool.execute("call-1", {
					edits: [
						{
							action: "add",
							block: "project",
							content: "OAuth providers return headers-only auth.",
							sourceReflectionId: "111111111111",
							reason: "frequently recalled invariant",
						},
						{
							action: "add",
							block: "user",
							content: "Prefers concise summaries.",
							sourceReflectionId: "ffffffffffff",
						},
						{
							action: "add",
							block: "task",
							content: "Unlinked automatic task.",
						},
					],
				});
				toolReplyText = res.content[0].text;
			}),
		});

		expect(toolReplyText).toContain("Accepted 1 edit; rejected 2.");
		expect(toolReplyText).toContain("add requires a valid active sourceReflectionId");
		expect(result).toHaveLength(1);
		expect(result?.[0]).toMatchObject({
			kind: "add",
			block: "project",
			content: "OAuth providers return headers-only auth.",
			sourceReflectionId: "111111111111",
			reason: "frequently recalled invariant",
		});
	});

	it("marks curator lines linked to inactive reflections as superseded in buildCuratorUserPrompt", () => {
		const staleTaskId = lineIdForContent("task", "Deploy to blue");
		const workingContext = foldWorkingContext([
			{
				type: "custom",
				id: "wc-1",
				customType: AMNESIA_WORKING_CONTEXT_UPDATED,
				data: {
					author: "curator",
					edits: [
						{
							kind: "add",
							block: "task",
							lineId: staleTaskId,
							content: "Deploy to blue",
							timestamp: "2026-12-17 10:00",
							sourceReflectionId: "aaaaaaaaaaaa",
						},
					],
				},
			},
		]);
		const rGreen = reflection("bbbbbbbbbbbb", ["cccccccccccc"], { content: "Deploy to green." });
		const prompt = buildCuratorUserPrompt({
			workingContext,
			activeReflections: [rGreen],
		});
		expect(prompt).toContain(`[${staleTaskId}] [ref:aaaaaaaaaaaa superseded] Deploy to blue`);
	});

	it("rejects curator edits targeting model-owned lines, model-rejected content, or the notes block", async () => {
		const modelLineId = lineIdForContent("project", "Never touch dist manually.");
		const curatorLineId = lineIdForContent("user", "Dislikes emojis.");
		const workingContext = foldWorkingContext([
			{
				type: "custom",
				id: "wc-1",
				customType: AMNESIA_WORKING_CONTEXT_UPDATED,
				data: {
					author: "model",
					edits: [
						{
							kind: "add",
							block: "project",
							lineId: modelLineId,
							content: "Never touch dist manually.",
							timestamp: "2026-12-12 13:00",
						},
					],
				},
			},
			{
				type: "custom",
				id: "wc-2",
				customType: AMNESIA_WORKING_CONTEXT_UPDATED,
				data: {
					author: "curator",
					edits: [
						{
							kind: "add",
							block: "user",
							lineId: curatorLineId,
							content: "Dislikes emojis.",
							timestamp: "2026-12-12 13:01",
						},
					],
				},
			},
			{
				type: "custom",
				id: "wc-3",
				customType: AMNESIA_WORKING_CONTEXT_UPDATED,
				data: {
					author: "model",
					edits: [{ kind: "retire", block: "user", lineId: curatorLineId, timestamp: "2026-12-12 13:02" }],
				},
			},
		]);

		let toolReply = "";
		const result = await runCurator({
			model: FAKE_MODEL,
			apiKey: "test",
			workingContext,
			activeReflections: [reflection("111111111111", ["aaaaaaaaaaaa"])],
			timestamp: FIXED_TIMESTAMP,
			agentLoop: fakeAgentLoop(async (_prompts, context) => {
				const tool = context.tools[0];
				const res = await tool.execute("call-1", {
					edits: [
						{ action: "update", block: "project", lineId: modelLineId, content: "Overwritten by curator" },
						{ action: "add", block: "user", content: "dislikes   emojis.", sourceReflectionId: "111111111111" },
						{ action: "add", block: "notes", content: "Curator trying to write notes" },
						{ action: "retire", block: "project", lineId: "bad-id" },
						{ action: "update", block: "task", content: "missing lineId" },
						{ action: "add", block: "task", content: "line1\nline2" },
						{ action: "add", block: "unknown_block", content: "nope" },
						{ action: "delete", block: "task", lineId: modelLineId },
					],
				});
				toolReply = res.content[0].text;
			}),
		});

		expect(result).toBeUndefined();
		expect(toolReply).toContain("Accepted 0 edits; rejected 8.");
		expect(toolReply).toContain("owned by the main model");
		expect(toolReply).toContain("previously retired or replaced by the main model");
		expect(toolReply).toContain("reserved for the main model");
		expect(toolReply).toContain("retire requires an 8-hex lineId");
		expect(toolReply).toContain("update requires an 8-hex lineId");
		expect(toolReply).toContain("requires non-empty single-line content");
		expect(toolReply).toContain('unknown block "unknown_block"');
		expect(toolReply).toContain('unknown action "delete"');
	});

	it("supports sequential retire-then-add within budget and preserves state across tool calls", async () => {
		const oldId = lineIdForContent("task", "Old task occupying the entire tight token budget right now.");
		const workingContext = foldWorkingContext([
			{
				type: "custom",
				id: "wc-1",
				customType: AMNESIA_WORKING_CONTEXT_UPDATED,
				data: {
					author: "curator",
					edits: [
						{
							kind: "add",
							block: "task",
							lineId: oldId,
							content: "Old task occupying the entire tight token budget right now.",
							timestamp: "2026-12-12 13:00",
						},
					],
				},
			},
		]);

		let firstReply = "";
		let secondReply = "";
		const result = await runCurator({
			model: FAKE_MODEL,
			apiKey: "test",
			workingContext,
			activeReflections: [reflection("111111111111", ["aaaaaaaaaaaa"], { content: "Switched to M2 curator." })],
			limits: { project: 500, user: 300, task: 20, notes: 500 },
			timestamp: FIXED_TIMESTAMP,
			agentLoop: fakeAgentLoop(async (_prompts, context) => {
				const tool = context.tools[0];
				const r1 = await tool.execute("call-1", {
					edits: [
						{ action: "add", block: "task", content: "New M2 curator task.", sourceReflectionId: "111111111111" },
					],
				});
				firstReply = r1.content[0].text;
				const r2 = await tool.execute("call-2", {
					edits: [
						{ action: "retire", block: "task", lineId: oldId, reason: "completed" },
						{ action: "add", block: "task", content: "New M2 curator task.", sourceReflectionId: "111111111111" },
					],
				});
				secondReply = r2.content[0].text;
			}),
		});

		expect(firstReply).toContain("Accepted 0 edits; rejected 1.");
		expect(firstReply).toContain("limit 20");
		expect(secondReply).toContain("Accepted 2 edits; rejected 0.");
		expect(result).toHaveLength(2);
		expect(result?.[0]).toMatchObject({ kind: "retire", block: "task", lineId: oldId, reason: "completed" });
		expect(result?.[1]).toMatchObject({ kind: "add", block: "task", content: "New M2 curator task." });
	});

	it("still runs when active reflections are empty if curator-managed blocks have lines to retire", async () => {
		const staleId = lineIdForContent("task", "Stale task line.");
		const workingContext = foldWorkingContext([
			{
				type: "custom",
				id: "wc-1",
				customType: AMNESIA_WORKING_CONTEXT_UPDATED,
				data: {
					author: "curator",
					edits: [
						{ kind: "add", block: "task", lineId: staleId, content: "Stale task line.", timestamp: "2026-12-12 13:00" },
					],
				},
			},
		]);

		const result = await runCurator({
			model: FAKE_MODEL,
			apiKey: "test",
			workingContext,
			activeReflections: [],
			timestamp: FIXED_TIMESTAMP,
			agentLoop: fakeAgentLoop(async (_prompts, context) => {
				await context.tools[0].execute("call-1", {
					edits: [{ action: "retire", block: "task", lineId: staleId, reason: "retracted" }],
				});
			}),
		});

		expect(result).toHaveLength(1);
		expect(result?.[0]).toMatchObject({ kind: "retire", block: "task", lineId: staleId });
	});

	it("skips curator when active reflections are empty and all managed lines are model-owned", async () => {
		const modelId = lineIdForContent("task", "Model-owned task line.");
		const workingContext = foldWorkingContext([
			{
				type: "custom",
				id: "wc-1",
				customType: AMNESIA_WORKING_CONTEXT_UPDATED,
				data: {
					author: "model",
					edits: [
						{
							kind: "add",
							block: "task",
							lineId: modelId,
							content: "Model-owned task line.",
							timestamp: "2026-12-12 13:00",
						},
					],
				},
			},
		]);
		let invoked = false;
		const result = await runCurator({
			model: FAKE_MODEL,
			apiKey: "test",
			workingContext,
			activeReflections: [],
			agentLoop: fakeAgentLoop(() => {
				invoked = true;
			}),
		});
		expect(result).toBeUndefined();
		expect(invoked).toBe(false);
	});

	it("handles non-array edits defensively in tool execution", async () => {
		let reply = "";
		const result = await runCurator({
			model: FAKE_MODEL,
			apiKey: "test",
			workingContext: emptyWorkingContext(),
			activeReflections: [reflection("111111111111", ["aaaaaaaaaaaa"])],
			agentLoop: fakeAgentLoop(async (_prompts, context) => {
				const res = await context.tools[0].execute("call-1", { edits: "not-an-array" });
				reply = res.content[0].text;
			}),
		});
		expect(result).toBeUndefined();
		expect(reply).toContain("edits must be a non-empty array");
	});

	it("throws CuratorStreamError on stream failure when no edits were accepted", async () => {
		await expect(
			runCurator({
				model: FAKE_MODEL,
				apiKey: "test",
				workingContext: emptyWorkingContext(),
				activeReflections: [reflection("111111111111", ["aaaaaaaaaaaa"])],
				agentLoop: fakeAgentLoop(() => {}, [
					{ message: { role: "assistant", stopReason: "error", errorMessage: "rate limit" } },
				]),
			}),
		).rejects.toThrow(CuratorStreamError);
	});
});
