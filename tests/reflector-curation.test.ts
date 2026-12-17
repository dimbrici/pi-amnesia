import { describe, expect, it } from "vitest";
import { runReflector } from "../src/agents/reflector/agent.js";
import { emptyWorkingContext, foldWorkingContext, lineIdForContent } from "../src/working-context/index.js";
import { observation, reflection } from "./fixtures/session.js";

function fakeLoop(handler: (prompts: any[], context: any, config: any) => Promise<void> | void): any {
	return (prompts: any[], context: any, config: any) => ({
		async *[Symbol.asyncIterator]() {},
		result: async () => {
			await handler(prompts, context, config);
			return {};
		},
	});
}

const FAKE_MODEL = { maxTokens: 8_192 } as any;

describe("reflector integrated working-context curation", () => {
	it("exposes edit_working_context alongside record_reflections and includes recall counts in prompt", async () => {
		const obs = observation("aaaaaaaaaaaa", { content: "Tests run via vitest." });
		const ref = reflection("111111111111", [obs.id], { content: "Tests run via vitest." });
		let seenToolNames: string[] = [];
		let seenPrompt = "";

		const result = await runReflector({
			model: FAKE_MODEL,
			apiKey: "k",
			reflections: [ref],
			observations: [obs],
			workingContext: emptyWorkingContext(),
			recallCounts: new Map([[ref.id, 3]]),
			timestamp: () => "2026-12-17 13:00",
			agentLoop: fakeLoop(async (prompts, context) => {
				seenToolNames = context.tools.map((t: any) => t.name);
				seenPrompt = prompts[0].content[0].text;
				const editTool = context.tools.find((t: any) => t.name === "edit_working_context");
				await editTool.execute("tc-1", {
					edits: [{ action: "add", block: "project", content: "Run tests via vitest.", sourceReflectionId: ref.id }],
				});
			}),
		});

		expect(seenToolNames).toEqual(["record_reflections", "edit_working_context"]);
		expect(seenPrompt).toContain("[recalls: 3]");
		expect(seenPrompt).toContain("CURRENT WORKING CONTEXT:");
		expect(result?.workingContextEdits).toHaveLength(1);
		expect(result?.workingContextEdits?.[0]).toMatchObject({
			kind: "add",
			block: "project",
			content: "Run tests via vitest.",
			sourceReflectionId: ref.id,
		});
	});

	it("accepts a newly recorded reflection id as sourceReflectionId within the same pass", async () => {
		const obs = observation("aaaaaaaaaaaa", { content: "Switched to canary deploys." });

		const result = await runReflector({
			model: FAKE_MODEL,
			apiKey: "k",
			reflections: [],
			observations: [obs],
			workingContext: emptyWorkingContext(),
			timestamp: () => "2026-12-17 13:00",
			agentLoop: fakeLoop(async (_prompts, context) => {
				const recordTool = context.tools.find((t: any) => t.name === "record_reflections");
				const editTool = context.tools.find((t: any) => t.name === "edit_working_context");
				const recOut = await recordTool.execute("tc-1", {
					reflections: [{ content: "Deployments use canary rollouts.", supportingObservationIds: [obs.id] }],
				});
				const newRefId = recOut.details?.acceptedIds?.[0] ?? "";
				await editTool.execute("tc-2", {
					edits: [
						{
							action: "add",
							block: "project",
							content: "Deploy via canary rollouts.",
							...(newRefId ? { sourceReflectionId: newRefId } : {}),
						},
					],
				});
			}),
		});

		expect(result?.reflections).toHaveLength(1);
		expect(result?.workingContextEdits).toHaveLength(1);
		expect(result?.workingContextEdits?.[0].content).toBe("Deploy via canary rollouts.");
	});

	it("enforces model-ownership protection and per-block token limits inside reflector curation", async () => {
		const obs = observation("aaaaaaaaaaaa", { content: "Keep PRs small." });
		const modelLineId = lineIdForContent("project", "Keep PRs small.");
		const wc = foldWorkingContext([
			{
				type: "custom",
				id: "wc-1",
				customType: "amnesia.working_context.updated",
				data: {
					author: "model",
					edits: [
						{
							kind: "add",
							block: "project",
							lineId: modelLineId,
							content: "Keep PRs small.",
							timestamp: "2026-12-17 12:00",
						},
					],
				},
			},
		]);

		let toolReply = "";
		const result = await runReflector({
			model: FAKE_MODEL,
			apiKey: "k",
			reflections: [],
			observations: [obs],
			workingContext: wc,
			workingContextLimits: { project: 20, user: 20, task: 20, notes: 20 },
			timestamp: () => "2026-12-17 13:00",
			agentLoop: fakeLoop(async (_prompts, context) => {
				const editTool = context.tools.find((t: any) => t.name === "edit_working_context");
				const out = await editTool.execute("tc-1", {
					edits: [
						{ action: "update", block: "project", lineId: modelLineId, content: "Attempt overwrite" },
						{ action: "add", block: "notes", content: "Attempt writing private notes" },
						{ action: "add", block: "task", content: "x".repeat(200) },
					],
				});
				toolReply = out.content[0].text;
			}),
		});

		expect(result).toBeUndefined();
		expect(toolReply).toContain("Accepted 0 edits; rejected 3.");
	});
});
