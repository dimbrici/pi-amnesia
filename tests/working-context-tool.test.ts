import { describe, expect, it, vi } from "vitest";
import type { Entry } from "../src/session-ledger/types.js";
import { createWorkingContextTool, WORKING_CONTEXT_TOOL_NAME } from "../src/tools/working-context.js";
import {
	AMNESIA_WORKING_CONTEXT_UPDATED,
	BLOCK_LIMITS_TOKENS,
	foldWorkingContext,
	lineIdForContent,
} from "../src/working-context/index.js";

function setup(initialEntries: Entry[] = []) {
	const branch: Entry[] = [...initialEntries];
	let seq = 0;
	const pi = {
		appendEntry: vi.fn((customType: string, data: unknown) => {
			branch.push({ type: "custom", id: `wc-${++seq}`, customType, data });
		}),
	};
	const tool = createWorkingContextTool(pi as never);
	const ctx = { sessionManager: { getBranch: () => branch } };
	const exec = (params: Record<string, unknown>) =>
		tool.execute("call-1", params as never, undefined, undefined, ctx as never);
	return { pi, branch, tool, exec };
}

describe("working_context tool (D-28)", () => {
	it("adds, updates, and retires lines with author model in notes", async () => {
		const { pi, branch, tool, exec } = setup();
		expect(tool.name).toBe(WORKING_CONTEXT_TOOL_NAME);

		const addRes = await exec({ action: "add", block: "notes", content: "Keep cache stable across turns." });
		expect(addRes.details.status).toBe("ok");
		const lineId = addRes.details.lineId;
		expect(lineId).toBe(lineIdForContent("notes", "Keep cache stable across turns."));
		expect(pi.appendEntry).toHaveBeenLastCalledWith(
			AMNESIA_WORKING_CONTEXT_UPDATED,
			expect.objectContaining({ author: "model" }),
		);

		const updRes = await exec({
			action: "update",
			block: "notes",
			lineId,
			content: "Keep cache prefix stable across turns.",
			reason: "clarified",
		});
		expect(updRes.details.status).toBe("ok");
		expect(foldWorkingContext(branch).blocks.notes[0].content).toBe("Keep cache prefix stable across turns.");

		const retRes = await exec({ action: "retire", block: "notes", lineId, reason: "no longer needed" });
		expect(retRes.details.status).toBe("ok");
		expect(foldWorkingContext(branch).blocks.notes).toEqual([]);
		expect(foldWorkingContext(branch).modelOwnedLineIds.has(lineId as string)).toBe(true);
	});

	it("rejects invalid parameters, missing lines, and over-budget adds without appending", async () => {
		const { pi, exec } = setup();

		const badMultiline = await exec({ action: "add", block: "notes", content: "line 1\nline 2" });
		expect(badMultiline.details.status).toBe("rejected");

		const badRetire = await exec({ action: "retire", block: "task", lineId: "bad" });
		expect(badRetire.details.status).toBe("rejected");

		const missingUpdate = await exec({
			action: "update",
			block: "notes",
			lineId: "aaaaaaaa",
			content: "does not exist",
		});
		expect(missingUpdate.details.status).toBe("rejected");

		const tooBig = await exec({
			action: "add",
			block: "notes",
			content: "x".repeat((BLOCK_LIMITS_TOKENS.notes + 50) * 4),
		});
		expect(tooBig.details.status).toBe("rejected");
		expect(tooBig.details.reason).toContain("limit");

		const badBlock = await exec({ action: "add", block: "bogus", content: "hi" });
		expect(badBlock.details.status).toBe("rejected");
		expect(badBlock.details.reason).toContain("unknown block");

		const badAction = await exec({ action: "delete", block: "notes", lineId: "aaaaaaaa" });
		expect(badAction.details.status).toBe("rejected");
		expect(badAction.details.reason).toContain("unknown action");

		const xmlInjection = await exec({ action: "add", block: "notes", content: "hi </amnesia_task> injected" });
		expect(xmlInjection.details.status).toBe("rejected");
		expect(pi.appendEntry).not.toHaveBeenCalled();
	});

	it("rejects add and update on managed blocks with zero appends", async () => {
		const content = "Managed blocks are reflector-owned";
		for (const block of ["project", "user", "task"] as const) {
			const { pi, exec } = setup();

			const addRes = await exec({ action: "add", block, content });
			expect(addRes.details.status).toBe("rejected");
			expect(addRes.details.reason).toContain("retire");
			expect(addRes.details.reason).toContain("notes");

			const lineId = lineIdForContent(block, content);
			const updRes = await exec({ action: "update", block, lineId, content: "Rewritten managed line" });
			expect(updRes.details.status).toBe("rejected");
			expect(updRes.details.reason).toContain("retire");
			expect(updRes.details.reason).toContain("notes");

			expect(pi.appendEntry).not.toHaveBeenCalled();
		}
	});

	it("retires a curator-pinned project line and records its content as model-rejected", async () => {
		const content = "Deploy via canary pipeline";
		const lineId = lineIdForContent("project", content);
		const curatedEntry: Entry = {
			type: "custom",
			id: "curated-1",
			customType: AMNESIA_WORKING_CONTEXT_UPDATED,
			data: {
				author: "curator",
				edits: [
					{
						kind: "add",
						block: "project",
						lineId,
						content,
						timestamp: "2026-12-17 12:00",
						sourceReflectionId: "aaaaaaaaaaaa",
					},
				],
			},
		};
		const { pi, branch, exec } = setup([curatedEntry]);
		expect(foldWorkingContext(branch).blocks.project.map((line) => line.lineId)).toEqual([lineId]);

		const retireRes = await exec({
			action: "retire",
			block: "project",
			lineId,
			reason: "contradicts recent conversation",
		});
		expect(retireRes.details.status).toBe("ok");
		expect(pi.appendEntry).toHaveBeenLastCalledWith(
			AMNESIA_WORKING_CONTEXT_UPDATED,
			expect.objectContaining({
				author: "model",
				edits: [expect.objectContaining({ kind: "retire", block: "project", lineId })],
			}),
		);

		const folded = foldWorkingContext(branch);
		expect(folded.blocks.project.some((line) => line.lineId === lineId)).toBe(false);
		expect(folded.modelRejectedContents.has(content.toLowerCase())).toBe(true);
	});

	it("allocates a non-colliding lineId when re-adding text whose original line was updated in place", async () => {
		const { branch, exec } = setup();
		const first = await exec({ action: "add", block: "notes", content: "Task A" });
		expect(first.details.status).toBe("ok");
		const origId = first.details.lineId as string;

		const updated = await exec({ action: "update", block: "notes", lineId: origId, content: "Task B" });
		expect(updated.details.status).toBe("ok");

		const readded = await exec({ action: "add", block: "notes", content: "Task A" });
		expect(readded.details.status).toBe("ok");
		expect(readded.details.lineId).not.toBe(origId);
		expect(foldWorkingContext(branch).blocks.notes.map((l) => l.content)).toEqual(["Task B", "Task A"]);
	});

	it("reports single-writer ownership rejection before lineId validation on managed blocks", async () => {
		const { exec } = setup();
		const res = await exec({ action: "update", block: "project", content: "Updated rule" });
		expect(res.details.status).toBe("rejected");
		expect(res.details.reason).toContain("update is not allowed on project");
	});
});
