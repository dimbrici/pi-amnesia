import { describe, expect, it } from "vitest";
import { runReflector } from "../src/agents/reflector/agent.js";
import {
	AMNESIA_WORKING_CONTEXT_UPDATED,
	emptyWorkingContext,
	foldWorkingContext,
	lineIdForContent,
} from "../src/working-context/index.js";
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

describe("reflector reflection-backed working-context pins (Design B)", () => {
	it("exposes only record_reflections, includes recall counts in prompt, and pins existing reflections via pinReflections", async () => {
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
				const recordTool = context.tools.find((t: any) => t.name === "record_reflections");
				await recordTool.execute("tc-1", {
					pinReflections: [{ reflectionId: ref.id, block: "project" }],
				});
			}),
		});

		expect(seenToolNames).toEqual(["record_reflections"]);
		expect(seenPrompt).toContain("[recalls: 3]");
		expect(seenPrompt).toContain("CURRENT WORKING CONTEXT:");
		expect(result?.workingContextEdits).toHaveLength(1);
		expect(result?.workingContextEdits?.[0]).toMatchObject({
			kind: "add",
			block: "project",
			content: "Tests run via vitest.",
			sourceReflectionId: ref.id,
		});
	});

	it("pins a newly recorded reflection inline via pin in one record_reflections call", async () => {
		const obs = observation("aaaaaaaaaaaa", { content: "Switched to canary deploys." });
		let recordReplyText = "";

		const result = await runReflector({
			model: FAKE_MODEL,
			apiKey: "k",
			reflections: [],
			observations: [obs],
			workingContext: emptyWorkingContext(),
			timestamp: () => "2026-12-17 13:00",
			agentLoop: fakeLoop(async (_prompts, context) => {
				const recordTool = context.tools.find((t: any) => t.name === "record_reflections");
				const recOut = await recordTool.execute("tc-1", {
					reflections: [
						{
							content: "Deployments use canary rollouts.",
							supportingObservationIds: [obs.id],
							pin: "project",
						},
					],
				});
				recordReplyText = recOut.content?.[0]?.text ?? "";
			}),
		});

		expect(result?.reflections).toHaveLength(1);
		const createdId = result?.reflections[0]?.id ?? "";
		expect(createdId).toMatch(/^[a-f0-9]{12}$/);
		expect(recordReplyText).toContain(createdId);
		expect(recordReplyText).toContain("Queued 1 pin");
		expect(result?.workingContextEdits).toHaveLength(1);
		expect(result?.workingContextEdits?.[0]).toMatchObject({
			kind: "add",
			block: "project",
			content: "Deployments use canary rollouts.",
			sourceReflectionId: createdId,
		});
	});

	it("auto-retires superseded pins and auto-follows replacement reflections into the same block", async () => {
		const obs = observation("aaaaaaaaaaaa", { content: "Switch deployment target from blue to green." });
		const oldRef = reflection("111111111111", [obs.id], { content: "Deploy to blue." });
		const oldLineId = lineIdForContent("project", oldRef.content);
		const wc = foldWorkingContext([
			{
				type: "custom",
				id: "wc-1",
				customType: AMNESIA_WORKING_CONTEXT_UPDATED,
				data: {
					author: "curator",
					edits: [
						{
							kind: "add",
							block: "project",
							lineId: oldLineId,
							content: oldRef.content,
							sourceReflectionId: oldRef.id,
							timestamp: "2026-12-17 12:00",
						},
					],
				},
			},
		]);

		const result = await runReflector({
			model: FAKE_MODEL,
			apiKey: "k",
			reflections: [oldRef],
			observations: [obs],
			workingContext: wc,
			timestamp: () => "2026-12-17 13:00",
			agentLoop: fakeLoop(async (_prompts, context) => {
				const recordTool = context.tools.find((t: any) => t.name === "record_reflections");
				// Note: no explicit `pin` on the replacement — it should inherit `project` automatically.
				await recordTool.execute("tc-1", {
					reflections: [
						{
							content: "Deploy to green.",
							supportingObservationIds: [obs.id],
							supersedes: [oldRef.id],
							supersessionReason: "Target changed to green",
						},
					],
				});
			}),
		});

		const newRefId = result?.reflections[0]?.id;
		expect(newRefId).toBeDefined();
		expect(result?.workingContextEdits).toEqual([
			expect.objectContaining({ kind: "retire", block: "project", lineId: oldLineId }),
			expect.objectContaining({
				kind: "add",
				block: "project",
				content: "Deploy to green.",
				sourceReflectionId: newRefId,
			}),
		]);
	});

	it("auto-retires retracted pins and supports explicit unpinReflectionIds", async () => {
		const obs = observation("aaaaaaaaaaaa", { content: "Retract blue and complete task." });
		const refA = reflection("111111111111", [obs.id], { content: "Deploy to blue." });
		const refB = reflection("222222222222", [obs.id], { content: "Finish migration checklist." });
		const lineA = lineIdForContent("project", refA.content);
		const lineB = lineIdForContent("task", refB.content);
		const wc = foldWorkingContext([
			{
				type: "custom",
				id: "wc-1",
				customType: AMNESIA_WORKING_CONTEXT_UPDATED,
				data: {
					author: "curator",
					edits: [
						{
							kind: "add",
							block: "project",
							lineId: lineA,
							content: refA.content,
							sourceReflectionId: refA.id,
							timestamp: "2026-12-17 12:00",
						},
						{
							kind: "add",
							block: "task",
							lineId: lineB,
							content: refB.content,
							sourceReflectionId: refB.id,
							timestamp: "2026-12-17 12:00",
						},
					],
				},
			},
		]);

		const result = await runReflector({
			model: FAKE_MODEL,
			apiKey: "k",
			reflections: [refA, refB],
			observations: [obs],
			workingContext: wc,
			timestamp: () => "2026-12-17 13:00",
			agentLoop: fakeLoop(async (_prompts, context) => {
				const recordTool = context.tools.find((t: any) => t.name === "record_reflections");
				await recordTool.execute("tc-1", {
					retractions: [{ reflectionId: refA.id, reason: "Cancelled" }],
					unpinReflectionIds: [refB.id],
				});
			}),
		});

		expect(result?.workingContextEdits).toEqual([
			expect.objectContaining({ kind: "retire", block: "project", lineId: lineA }),
			expect.objectContaining({ kind: "retire", block: "task", lineId: lineB }),
		]);
	});

	it("preserves model-owned lines and deterministically evicts lowest-recall curator pins to fit per-block limits", async () => {
		const obs = observation("aaaaaaaaaaaa", { content: "Important architecture rule." });
		const refLow = reflection("111111111111", [obs.id], { content: "Low recall older pin." });
		const refHigh = reflection("222222222222", [obs.id], { content: "High recall vital pin." });
		const modelLineId = lineIdForContent("project", "Model owned rule.");
		const lowLineId = lineIdForContent("project", refLow.content);
		const highLineId = lineIdForContent("project", refHigh.content);

		const wc = foldWorkingContext([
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
							content: "Model owned rule.",
							timestamp: "2026-12-17 12:00",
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
							block: "project",
							lineId: highLineId,
							content: refHigh.content,
							sourceReflectionId: refHigh.id,
							timestamp: "2026-12-17 12:01",
						},
						{
							kind: "add",
							block: "project",
							lineId: lowLineId,
							content: refLow.content,
							sourceReflectionId: refLow.id,
							timestamp: "2026-12-17 12:02",
						},
					],
				},
			},
		]);

		const result = await runReflector({
			model: FAKE_MODEL,
			apiKey: "k",
			reflections: [refHigh, refLow],
			observations: [obs],
			workingContext: wc,
			recallCounts: new Map([
				[refHigh.id, 5],
				[refLow.id, 0],
			]),
			// Enough for model line + 2 pins (~25 tokens), forcing eviction of the lowest-recall pin (refLow).
			workingContextLimits: { project: 26, user: 300, task: 500, notes: 500 },
			timestamp: () => "2026-12-17 13:00",
			agentLoop: fakeLoop(async (_prompts, context) => {
				const recordTool = context.tools.find((t: any) => t.name === "record_reflections");
				await recordTool.execute("tc-1", {
					reflections: [
						{
							content: "New critical pin.",
							supportingObservationIds: [obs.id],
							pin: "project",
						},
					],
				});
			}),
		});

		expect(result?.workingContextEdits).toEqual([
			expect.objectContaining({
				kind: "retire",
				block: "project",
				lineId: lowLineId,
				reason: "evicted for pin budget",
			}),
			expect.objectContaining({ kind: "add", block: "project", content: "New critical pin." }),
		]);
		expect(result?.workingContextEdits?.some((e) => e.lineId === modelLineId)).toBe(false);
		expect(result?.workingContextEdits?.some((e) => e.lineId === highLineId)).toBe(false);
	});

	it("marks superseded linked lines in the reflector prompt and does not re-add model-rejected content", async () => {
		const obs = observation("aaaaaaaaaaaa", { content: "Deploy to green." });
		const activeRef = reflection("222222222222", [obs.id], { content: "Deploy to green." });
		const staleLineId = lineIdForContent("task", "Deploy to blue");
		const rejectedLineId = lineIdForContent("project", "Rejected rule.");
		const wc = foldWorkingContext([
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
							lineId: staleLineId,
							content: "Deploy to blue",
							sourceReflectionId: "111111111111",
							timestamp: "2026-12-17 12:00",
						},
						{
							kind: "add",
							block: "project",
							lineId: rejectedLineId,
							content: "Rejected rule.",
							timestamp: "2026-12-17 12:00",
						},
					],
				},
			},
			{
				type: "custom",
				id: "wc-2",
				customType: AMNESIA_WORKING_CONTEXT_UPDATED,
				data: {
					author: "model",
					edits: [{ kind: "retire", block: "project", lineId: rejectedLineId, timestamp: "2026-12-17 12:05" }],
				},
			},
		]);

		let seenPrompt = "";
		const result = await runReflector({
			model: FAKE_MODEL,
			apiKey: "k",
			reflections: [activeRef],
			observations: [obs],
			workingContext: wc,
			timestamp: () => "2026-12-17 13:00",
			agentLoop: fakeLoop(async (prompts, context) => {
				seenPrompt = prompts[0].content[0].text;
				const recordTool = context.tools.find((t: any) => t.name === "record_reflections");
				await recordTool.execute("tc-1", {
					reflections: [{ content: "Rejected rule.", supportingObservationIds: [obs.id], pin: "project" }],
				});
			}),
		});

		expect(seenPrompt).toContain("[ref:111111111111 superseded]");
		// Stale pin retired automatically; model-rejected content NOT re-added.
		expect(result?.workingContextEdits).toEqual([
			expect.objectContaining({ kind: "retire", block: "task", lineId: staleLineId }),
		]);
	});

	it("keeps active pinned reflections when omitted from the bounded prompt slice via allActiveReflections", async () => {
		const obs = observation("aaaaaaaaaaaa", { content: "Recent unrelated log." });
		const pinnedRef = reflection("111111111111", [obs.id], { content: "Always use Postgres 16." });
		const recentRef = reflection("222222222222", [obs.id], { content: "Recent build succeeded." });
		const pinnedLineId = lineIdForContent("project", pinnedRef.content);
		const wc = foldWorkingContext([
			{
				type: "custom",
				id: "wc-1",
				customType: AMNESIA_WORKING_CONTEXT_UPDATED,
				data: {
					author: "curator",
					edits: [
						{
							kind: "add",
							block: "project",
							lineId: pinnedLineId,
							content: pinnedRef.content,
							sourceReflectionId: pinnedRef.id,
							timestamp: "2026-12-17 12:00",
						},
					],
				},
			},
		]);

		let seenPrompt = "";
		const result = await runReflector({
			model: FAKE_MODEL,
			apiKey: "k",
			// Bounded prompt slice omits pinnedRef, while full branch still has it active.
			reflections: [recentRef],
			allActiveReflections: [pinnedRef, recentRef],
			observations: [obs],
			workingContext: wc,
			timestamp: () => "2026-12-17 13:00",
			agentLoop: fakeLoop(async (prompts) => {
				seenPrompt = prompts[0].content[0].text;
			}),
		});

		expect(seenPrompt).not.toContain("superseded");
		expect(result).toBeUndefined();
	});

	it("does not auto-follow replacedById when the superseded reflection was explicitly unpinned", async () => {
		const obs = observation("aaaaaaaaaaaa", { content: "Task switched." });
		const oldRef = reflection("111111111111", [obs.id], { content: "Ship feature A." });
		const oldLineId = lineIdForContent("task", oldRef.content);
		const wc = foldWorkingContext([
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
							lineId: oldLineId,
							content: oldRef.content,
							sourceReflectionId: oldRef.id,
							timestamp: "2026-12-17 12:00",
						},
					],
				},
			},
		]);

		const result = await runReflector({
			model: FAKE_MODEL,
			apiKey: "k",
			reflections: [oldRef],
			observations: [obs],
			workingContext: wc,
			timestamp: () => "2026-12-17 13:00",
			agentLoop: fakeLoop(async (_prompts, context) => {
				const recordTool = context.tools.find((t: any) => t.name === "record_reflections");
				await recordTool.execute("tc-1", {
					reflections: [
						{
							content: "Feature A completed and archived.",
							supportingObservationIds: [obs.id],
							supersedes: [oldRef.id],
						},
					],
					unpinReflectionIds: [oldRef.id],
				});
			}),
		});

		expect(result?.workingContextEdits).toEqual([
			expect.objectContaining({
				kind: "retire",
				block: "task",
				lineId: oldLineId,
				reason: "unpinned by reflector",
			}),
		]);
	});

	it("ignores invalid managed block names at runtime without throwing", async () => {
		const obs = observation("aaaaaaaaaaaa", { content: "Rule." });
		const existing = reflection("111111111111", [obs.id], { content: "Existing rule." });
		const wc = foldWorkingContext([]);

		const result = await runReflector({
			model: FAKE_MODEL,
			apiKey: "k",
			reflections: [existing],
			observations: [obs],
			workingContext: wc,
			timestamp: () => "2026-12-17 13:00",
			agentLoop: fakeLoop(async (_prompts, context) => {
				const recordTool = context.tools.find((t: any) => t.name === "record_reflections");
				await recordTool.execute("tc-1", {
					reflections: [
						{
							content: "New rule with invalid block.",
							supportingObservationIds: [obs.id],
							pin: "notes",
						},
					],
					pinReflections: [{ reflectionId: existing.id, block: "unknown_block" }],
				});
			}),
		});

		expect(result?.reflections).toHaveLength(1);
		expect(result?.workingContextEdits).toBeUndefined();
	});
});
