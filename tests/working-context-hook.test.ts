import path from "node:path";
import { pathToFileURL } from "node:url";
import { getPackageDir } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { applyWorkingContextToSections, registerWorkingContextHook } from "../src/hooks/working-context-hook.js";
import {
	AMNESIA_OBSERVATIONS_RECORDED,
	AMNESIA_REFLECTIONS_RECORDED,
	AMNESIA_REFLECTIONS_SUPERSEDED,
	type Entry,
} from "../src/session-ledger/types.js";
import {
	AMNESIA_WORKING_CONTEXT_UPDATED,
	BLOCK_SECTION_NAMES,
	lineIdForContent,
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

describe("working-context before_agent_start hook (D-51)", () => {
	it("populates Pi 1.8 systemPromptOptions.sections and clears blocks that become empty", () => {
		const idProject = lineIdForContent("project", "Tests run with npm test.");
		const idNote = lineIdForContent("notes", "Double-check cache prefix.");
		const branch: Entry[] = [
			wcEntry("wc-1", "curator", [
				{
					kind: "add",
					block: "project",
					lineId: idProject,
					content: "Tests run with npm test.",
					timestamp: "2026-12-12 13:00",
				},
			]),
			wcEntry("wc-2", "model", [
				{
					kind: "add",
					block: "notes",
					lineId: idNote,
					content: "Double-check cache prefix.",
					timestamp: "2026-12-12 13:01",
				},
			]),
		];

		let handler: ((event: unknown, ctx: unknown) => void) | undefined;
		const pi = {
			on: vi.fn((event: string, fn: (event: unknown, ctx: unknown) => void) => {
				if (event === "before_agent_start") handler = fn;
			}),
		};
		registerWorkingContextHook(pi as never);
		expect(handler).toBeDefined();

		const sections: Record<string, string> = { unrelated: "keep me", [BLOCK_SECTION_NAMES.user]: "stale" };
		const ctx = { sessionManager: { getBranch: () => branch } };
		handler?.({ systemPromptOptions: { sections } }, ctx);

		expect(sections.unrelated).toBe("keep me");
		expect(sections[BLOCK_SECTION_NAMES.user]).toBeUndefined();
		expect(sections[BLOCK_SECTION_NAMES.project]).toContain("Tests run with npm test.");
		expect(sections[BLOCK_SECTION_NAMES.notes]).toContain("Double-check cache prefix.");

		// Retiring the note removes its section on the next turn.
		branch.push(
			wcEntry("wc-3", "model", [{ kind: "retire", block: "notes", lineId: idNote, timestamp: "2026-12-12 13:05" }]),
		);
		handler?.({ systemPromptOptions: { sections } }, ctx);
		expect(sections[BLOCK_SECTION_NAMES.notes]).toBeUndefined();
	});

	it("produces valid XML-wrapped sections accepted by Pi's real buildSystemPromptSections and diffSystemPromptSections", async () => {
		const systemPromptMod = (await import(
			pathToFileURL(path.join(getPackageDir(), "dist/core/system-prompt.js")).href
		)) as {
			buildSystemPromptSections: (input: { cwd: string; sections?: Record<string, string> }) => Record<string, string>;
			diffSystemPromptSections: (
				previous: Record<string, string | null>,
				current: Record<string, string>,
			) => Record<string, string | null> | undefined;
		};

		const idTask = lineIdForContent("task", "Verify Pi 1.8 section wrapping.");
		const entries: Entry[] = [
			wcEntry("wc-1", "model", [
				{
					kind: "add",
					block: "task",
					lineId: idTask,
					content: "Verify Pi 1.8 section wrapping.",
					timestamp: "2026-12-12 13:00",
				},
			]),
		];
		const customSections: Record<string, string> = {};
		applyWorkingContextToSections(entries, customSections);

		const built = systemPromptMod.buildSystemPromptSections({
			cwd: "/tmp/pi-amnesia-test",
			sections: customSections,
		});

		expect(built[BLOCK_SECTION_NAMES.task]).toMatch(/^<amnesia_task>\n[\s\S]+\n<\/amnesia_task>$/);
		expect(built[BLOCK_SECTION_NAMES.task]).toContain(`[${idTask}] Verify Pi 1.8 section wrapping.`);

		// Next turn with unchanged working context produces no section diff.
		const sameSections: Record<string, string> = {};
		applyWorkingContextToSections(entries, sameSections);
		const builtSame = systemPromptMod.buildSystemPromptSections({
			cwd: "/tmp/pi-amnesia-test",
			sections: sameSections,
		});
		expect(systemPromptMod.diffSystemPromptSections(built, builtSame)).toBeUndefined();

		// Retiring the line produces a null removal patch for only that section.
		entries.push(
			wcEntry("wc-2", "model", [{ kind: "retire", block: "task", lineId: idTask, timestamp: "2026-12-12 13:05" }]),
		);
		const nextSections: Record<string, string> = { ...sameSections };
		applyWorkingContextToSections(entries, nextSections);
		const builtAfterRetire = systemPromptMod.buildSystemPromptSections({
			cwd: "/tmp/pi-amnesia-test",
			sections: nextSections,
		});
		expect(systemPromptMod.diffSystemPromptSections(built, builtAfterRetire)).toEqual({
			[BLOCK_SECTION_NAMES.task]: null,
		});
	});

	it("hides automatic reminders linked to superseded reflections while preserving manual notes and restoring exact-ID reverted corrections", () => {
		const obsId = "cccccccccccc";
		const refBlueId = "aaaaaaaaaaaa";
		const refGreenId = "bbbbbbbbbbbb";
		const taskLinkedId = lineIdForContent("task", "Deploy to blue");
		const taskUnlinkedId = lineIdForContent("task", "Legacy unlinked reminder");
		const notesId = lineIdForContent("notes", "Deploy to blue");

		const baseEntries: Entry[] = [
			{ type: "message", id: "src-1", message: { role: "user", content: "Deploy to blue" } },
			{
				type: "custom",
				id: "obs-1",
				customType: AMNESIA_OBSERVATIONS_RECORDED,
				data: {
					coversUpToId: "src-1",
					observations: [
						{
							id: obsId,
							content: "Deploy to blue",
							timestamp: "2026-12-17 10:00",
							relevance: "high",
							sourceEntryIds: ["src-1"],
							tokenCount: 10,
						},
					],
				},
			},
			{
				type: "custom",
				id: "ref-1",
				customType: AMNESIA_REFLECTIONS_RECORDED,
				data: {
					coversUpToId: "src-1",
					reflections: [
						{
							id: refBlueId,
							content: "Deploy to blue",
							supportingObservationIds: [obsId],
							tokenCount: 10,
							timestamp: "2026-12-17 10:00",
						},
					],
				},
			},
			wcEntry("wc-1", "curator", [
				{
					kind: "add",
					block: "task",
					lineId: taskLinkedId,
					content: "Deploy to blue",
					timestamp: "2026-12-17 10:00",
					sourceReflectionId: refBlueId,
				},
				{
					kind: "add",
					block: "task",
					lineId: taskUnlinkedId,
					content: "Legacy unlinked reminder",
					timestamp: "2026-12-17 10:00",
				},
			]),
			wcEntry("wc-2", "model", [
				{
					kind: "add",
					block: "notes",
					lineId: notesId,
					content: "Deploy to blue",
					timestamp: "2026-12-17 10:01",
				},
			]),
		];

		const beforeSections: Record<string, string> = {};
		applyWorkingContextToSections(baseEntries, beforeSections);
		expect(beforeSections[BLOCK_SECTION_NAMES.task]).toContain("Deploy to blue");

		const afterCancel: Entry[] = [
			...baseEntries,
			{
				type: "custom",
				id: "ref-2",
				customType: AMNESIA_REFLECTIONS_RECORDED,
				data: {
					coversUpToId: "src-1",
					reflections: [
						{
							id: refGreenId,
							content: "Deploy to green (blue cancelled)",
							supportingObservationIds: [obsId],
							tokenCount: 10,
							timestamp: "2026-12-17 10:05",
						},
					],
				},
			},
			{
				type: "custom",
				id: "sup-1",
				customType: AMNESIA_REFLECTIONS_SUPERSEDED,
				data: {
					coversUpToId: "src-1",
					supersessions: [{ supersededId: refBlueId, replacedById: refGreenId, reason: "cancelled" }],
				},
			},
		];
		const cancelledSections: Record<string, string> = {};
		applyWorkingContextToSections(afterCancel, cancelledSections);
		expect(cancelledSections[BLOCK_SECTION_NAMES.task]).not.toContain("Deploy to blue");
		expect(cancelledSections[BLOCK_SECTION_NAMES.task]).toContain("Legacy unlinked reminder");
		expect(cancelledSections[BLOCK_SECTION_NAMES.notes]).toContain("Deploy to blue");

		const afterRevert: Entry[] = [
			...afterCancel,
			{
				type: "custom",
				id: "ref-3",
				customType: AMNESIA_REFLECTIONS_RECORDED,
				data: {
					coversUpToId: "src-1",
					reflections: [
						{
							id: refBlueId,
							content: "Deploy to blue",
							supportingObservationIds: [obsId],
							tokenCount: 10,
							timestamp: "2026-12-17 10:10",
						},
					],
				},
			},
		];
		const revertedSections: Record<string, string> = {};
		applyWorkingContextToSections(afterRevert, revertedSections);
		expect(revertedSections[BLOCK_SECTION_NAMES.task]).toContain("Deploy to blue");
	});

	it("renders live reflection text as the single source of truth for pinned curator lines", () => {
		const refId = "dddddddddddd";
		const pinId = lineIdForContent("project", "Stale paraphrase");
		const entries: Entry[] = [
			{ type: "message", id: "src-1", message: { role: "user", content: "Use signed_probe for deployments" } },
			{
				type: "custom",
				id: "ref-1",
				customType: AMNESIA_REFLECTIONS_RECORDED,
				data: {
					coversUpToId: "src-1",
					reflections: [
						{
							id: refId,
							content: "All deployments use signed_probe.",
							supportingObservationIds: ["eeeeeeeeeeee"],
							tokenCount: 10,
							timestamp: "2026-12-17 10:00",
						},
					],
				},
			},
			wcEntry("wc-1", "curator", [
				{
					kind: "add",
					block: "project",
					lineId: pinId,
					content: "Stale paraphrase",
					sourceReflectionId: refId,
					timestamp: "2026-12-17 10:01",
				},
			]),
		];
		const sections: Record<string, string> = {};
		applyWorkingContextToSections(entries, sections);
		expect(sections[BLOCK_SECTION_NAMES.project]).toContain("All deployments use signed_probe.");
		expect(sections[BLOCK_SECTION_NAMES.project]).not.toContain("Stale paraphrase");
	});
});
