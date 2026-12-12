import { describe, expect, it } from "vitest";
import type { Entry } from "../src/session-ledger/types.js";
import {
	AMNESIA_WORKING_CONTEXT_UPDATED,
	applyWorkingContextEdits,
	BLOCK_LIMITS_TOKENS,
	BLOCK_SECTION_NAMES,
	buildWorkingContextUpdatedData,
	countRecallsByMemoryId,
	emptyWorkingContext,
	foldWorkingContext,
	formatWorkingContextForPrompt,
	isWorkingContextEdit,
	isWorkingContextUpdatedEntry,
	lineIdForContent,
	renderWorkingContextSections,
	type WorkingContextEdit,
} from "../src/working-context/index.js";

function wcEntry(id: string, author: "curator" | "model", edits: WorkingContextEdit[]): Entry {
	return {
		type: "custom",
		id,
		customType: AMNESIA_WORKING_CONTEXT_UPDATED,
		data: { author, edits },
	};
}

describe("working-context types and guards", () => {
	it("validates add, update, and retire edits and rejects malformed ones", () => {
		const id = lineIdForContent("project", "Run npm test before commits.");
		expect(id).toMatch(/^[a-f0-9]{8}$/);
		expect(
			isWorkingContextEdit({
				kind: "add",
				block: "project",
				lineId: id,
				content: "Run npm test before commits.",
				timestamp: "2026-12-12 13:00",
				sourceReflectionId: "aaaaaaaaaaaa",
			}),
		).toBe(true);
		expect(
			isWorkingContextEdit({
				kind: "add",
				block: "notes",
				lineId: id,
				content: "Free-form scratchpad note.",
				timestamp: "2026-12-12 13:01",
			}),
		).toBe(true);
		expect(
			isWorkingContextEdit({
				kind: "retire",
				block: "task",
				lineId: id,
				timestamp: "2026-12-12 13:05",
				reason: "task completed",
			}),
		).toBe(true);
		// Rejects multiline, invalid block, invalid lineId, invalid sourceReflectionId
		expect(
			isWorkingContextEdit({
				kind: "add",
				block: "project",
				lineId: id,
				content: "line 1\nline 2",
				timestamp: "2026-12-12 13:00",
			}),
		).toBe(false);
		expect(
			isWorkingContextEdit({
				kind: "add",
				block: "unknown",
				lineId: id,
				content: "valid",
				timestamp: "2026-12-12 13:00",
			}),
		).toBe(false);
		expect(
			isWorkingContextEdit({
				kind: "add",
				block: "user",
				lineId: "bad-id",
				content: "valid",
				timestamp: "2026-12-12 13:00",
			}),
		).toBe(false);
		expect(
			isWorkingContextEdit({
				kind: "add",
				block: "user",
				lineId: id,
				content: "valid",
				timestamp: "2026-12-12 13:00",
				sourceReflectionId: "short",
			}),
		).toBe(false);
	});

	it("builds and recognizes amnesia.working_context.updated entries", () => {
		const id = lineIdForContent("user", "Prefers concise updates.");
		const edit: WorkingContextEdit = {
			kind: "add",
			block: "user",
			lineId: id,
			content: "Prefers concise updates.",
			timestamp: "2026-12-12 13:00",
		};
		expect(buildWorkingContextUpdatedData({ author: "curator", edits: [] })).toBeUndefined();
		expect(buildWorkingContextUpdatedData({ author: "curator", edits: [edit], coversUpToId: "" })).toBeUndefined();
		const data = buildWorkingContextUpdatedData({ author: "curator", edits: [edit], coversUpToId: "u1" });
		expect(data).toEqual({ author: "curator", edits: [edit], coversUpToId: "u1" });
		expect(
			isWorkingContextUpdatedEntry({
				type: "custom",
				id: "wc-1",
				customType: AMNESIA_WORKING_CONTEXT_UPDATED,
				data,
			}),
		).toBe(true);
	});
});

describe("working-context fold and model-wins precedence (D-27, D-28)", () => {
	it("folds add, update, and retire edits across blocks and ignores invalid entries", () => {
		const id1 = lineIdForContent("project", "Use Biome for formatting.");
		const id2 = lineIdForContent("task", "Build M2 working-context ledger.");
		const entries: Entry[] = [
			wcEntry("wc-1", "curator", [
				{
					kind: "add",
					block: "project",
					lineId: id1,
					content: "Use Biome for formatting.",
					timestamp: "2026-12-12 13:00",
				},
				{
					kind: "add",
					block: "task",
					lineId: id2,
					content: "Build M2 working-context ledger.",
					timestamp: "2026-12-12 13:00",
				},
			]),
			wcEntry("wc-2", "model", [
				{
					kind: "update",
					block: "task",
					lineId: id2,
					content: "Finish M2a working-context PR.",
					timestamp: "2026-12-12 13:10",
					reason: "narrowed scope",
				},
			]),
			{
				type: "custom",
				id: "bad",
				customType: AMNESIA_WORKING_CONTEXT_UPDATED,
				data: { author: "curator", edits: [] },
			},
		];

		const folded = foldWorkingContext(entries);

		expect(folded.blocks.project.map((l) => l.content)).toEqual(["Use Biome for formatting."]);
		expect(folded.blocks.task.map((l) => l.content)).toEqual(["Finish M2a working-context PR."]);
		expect(folded.blocks.task[0].author).toBe("model");
		expect(folded.modelOwnedLineIds.has(id2)).toBe(true);
		expect(folded.modelOwnedLineIds.has(id1)).toBe(false);
		expect(folded.history).toHaveLength(3);
	});

	it("reserves the notes block for the main model and blocks curator edits to it", () => {
		const idNote = lineIdForContent("notes", "Remember to verify cache hits after compaction.");
		const curatorTry = applyWorkingContextEdits({
			state: emptyWorkingContext(),
			author: "curator",
			edits: [
				{
					kind: "add",
					block: "notes",
					lineId: idNote,
					content: "Remember to verify cache hits after compaction.",
					timestamp: "2026-12-12 13:00",
				},
			],
		});
		expect(curatorTry.accepted).toEqual([]);
		expect(curatorTry.rejected[0].reason).toContain("reserved for the main model");

		const modelTry = applyWorkingContextEdits({
			state: emptyWorkingContext(),
			author: "model",
			edits: [
				{
					kind: "add",
					block: "notes",
					lineId: idNote,
					content: "Remember to verify cache hits after compaction.",
					timestamp: "2026-12-12 13:00",
				},
			],
		});
		expect(modelTry.accepted).toHaveLength(1);
		expect(modelTry.state.blocks.notes.map((l) => l.content)).toEqual([
			"Remember to verify cache hits after compaction.",
		]);
	});

	it("blocks the curator from overwriting model-owned lines or re-adding model-retired facts", () => {
		const idRule = lineIdForContent("user", "Always write verbose summaries.");
		const idNew = lineIdForContent("user", "Different id same content.");
		const entries: Entry[] = [
			wcEntry("wc-1", "curator", [
				{
					kind: "add",
					block: "user",
					lineId: idRule,
					content: "Always write verbose summaries.",
					timestamp: "2026-12-12 13:00",
				},
			]),
			wcEntry("wc-2", "model", [
				{ kind: "retire", block: "user", lineId: idRule, timestamp: "2026-12-12 13:05", reason: "user prefers terse" },
			]),
		];
		const state = foldWorkingContext(entries);

		const outcome = applyWorkingContextEdits({
			state,
			author: "curator",
			edits: [
				{ kind: "add", block: "user", lineId: idRule, content: "Something else.", timestamp: "2026-12-12 13:10" },
				{
					kind: "add",
					block: "user",
					lineId: idNew,
					content: "  always write verbose summaries. ",
					timestamp: "2026-12-12 13:10",
				},
			],
		});

		expect(outcome.accepted).toEqual([]);
		expect(outcome.rejected).toHaveLength(2);
		expect(outcome.rejected[0].reason).toContain("owned by the main model");
		expect(outcome.rejected[1].reason).toContain("retired by the main model");
	});

	it("enforces per-block token limits and lets a retire free space for an add in the same batch", () => {
		const idOld = lineIdForContent("user", "Old line filling the tiny budget completely.");
		const idNew = lineIdForContent("user", "New line fitting after retirement.");
		const initial = applyWorkingContextEdits({
			state: emptyWorkingContext(),
			author: "curator",
			limits: { ...BLOCK_LIMITS_TOKENS, user: 20 },
			edits: [
				{
					kind: "add",
					block: "user",
					lineId: idOld,
					content: "Old line filling the tiny budget completely.",
					timestamp: "2026-12-12 13:00",
				},
			],
		}).state;

		// Adding without retiring exceeds 20 tokens
		const overflow = applyWorkingContextEdits({
			state: initial,
			author: "curator",
			limits: { ...BLOCK_LIMITS_TOKENS, user: 20 },
			edits: [
				{
					kind: "add",
					block: "user",
					lineId: idNew,
					content: "New line fitting after retirement.",
					timestamp: "2026-12-12 13:05",
				},
			],
		});
		expect(overflow.accepted).toEqual([]);
		expect(overflow.rejected[0].reason).toContain("limit 20");

		// Retiring first then adding in the same batch succeeds
		const swapped = applyWorkingContextEdits({
			state: initial,
			author: "curator",
			limits: { ...BLOCK_LIMITS_TOKENS, user: 20 },
			edits: [
				{ kind: "retire", block: "user", lineId: idOld, timestamp: "2026-12-12 13:05", reason: "replaced" },
				{
					kind: "add",
					block: "user",
					lineId: idNew,
					content: "New line fitting after retirement.",
					timestamp: "2026-12-12 13:05",
				},
			],
		});
		expect(swapped.accepted).toHaveLength(2);
		expect(swapped.rejected).toEqual([]);
		expect(swapped.state.blocks.user.map((l) => l.lineId)).toEqual([idNew]);
	});
});

describe("working-context rendering and recall counts (D-17, D-29, D-51)", () => {
	it("renders only non-empty blocks in stable-first section order", () => {
		const idRule = lineIdForContent("project", "Zero AI attribution in commits.");
		const idTask = lineIdForContent("task", "Implement M2 working context.");
		const idNote = lineIdForContent("notes", "Check section diff behavior.");
		const folded = foldWorkingContext([
			wcEntry("wc-1", "curator", [
				{
					kind: "add",
					block: "task",
					lineId: idTask,
					content: "Implement M2 working context.",
					timestamp: "2026-12-12 13:00",
				},
				{
					kind: "add",
					block: "project",
					lineId: idRule,
					content: "Zero AI attribution in commits.",
					timestamp: "2026-12-12 13:00",
				},
			]),
			wcEntry("wc-2", "model", [
				{
					kind: "add",
					block: "notes",
					lineId: idNote,
					content: "Check section diff behavior.",
					timestamp: "2026-12-12 13:01",
				},
			]),
		]);

		const sections = renderWorkingContextSections(folded);

		expect(Object.keys(sections)).toEqual([
			BLOCK_SECTION_NAMES.project,
			BLOCK_SECTION_NAMES.task,
			BLOCK_SECTION_NAMES.notes,
		]);
		expect(sections[BLOCK_SECTION_NAMES.project]).toContain(`[${idRule}] Zero AI attribution in commits.`);
		expect(sections[BLOCK_SECTION_NAMES.project]).toContain("/ 500 tokens");
		expect(sections[BLOCK_SECTION_NAMES.notes]).toContain(`[${idNote}] Check section diff behavior.`);
		expect(sections[BLOCK_SECTION_NAMES.user]).toBeUndefined();

		const inspection = formatWorkingContextForPrompt(folded);
		expect(inspection).toContain("### user (~0 / 300 tokens)");
		expect(inspection).toContain("(empty)");
		expect(inspection).toContain("Recent working-context edit history");
	});

	it("counts successful memory recalls from branch toolResult entries", () => {
		const entries: Entry[] = [
			{
				type: "message",
				id: "tr-1",
				message: {
					role: "toolResult",
					toolName: "recall",
					details: { status: "ok", memoryId: "aaaaaaaaaaaa", reflections: [{ id: "aaaaaaaaaaaa" }] },
				},
			},
			{
				type: "message",
				id: "tr-2",
				message: {
					role: "toolResult",
					toolName: "recall",
					details: { status: "ok", memoryId: "aaaaaaaaaaaa", reflections: [{ id: "aaaaaaaaaaaa" }] },
				},
			},
			{
				type: "message",
				id: "tr-3",
				message: {
					role: "toolResult",
					toolName: "recall",
					details: { status: "not_found", memoryId: "bbbbbbbbbbbb" },
				},
			},
			{
				type: "message",
				id: "tr-4",
				message: {
					role: "toolResult",
					toolName: "read",
					details: { memoryId: "cccccccccccc" },
				},
			},
		];

		const counts = countRecallsByMemoryId(entries);

		expect(counts.get("aaaaaaaaaaaa")).toBe(2);
		expect(counts.get("bbbbbbbbbbbb")).toBeUndefined();
		expect(counts.get("cccccccccccc")).toBeUndefined();
	});
});
