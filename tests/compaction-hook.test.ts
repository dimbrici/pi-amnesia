import { describe, expect, it, vi } from "vitest";

import { registerCompactionHook } from "../src/hooks/compaction-hook.js";
import { AMNESIA_WORKING_CONTEXT_UPDATED, lineIdForContent } from "../src/working-context/index.js";
import {
	compactionEntry,
	memoryDetails,
	observation,
	observationsDroppedEntry,
	observationsRecordedEntry,
	oldV2CompactionDetails,
	oldV2ObservationEntry,
	reflection,
	reflectionsRecordedEntry,
	type TestEntry,
	textCustomMessage,
} from "./fixtures/session.js";

function setup(args: { entries: TestEntry[]; observationsPoolMaxTokens?: number; compactHookInFlight?: boolean }) {
	let handler: ((event: unknown, ctx: unknown) => Promise<unknown>) | undefined;
	const pi = {
		on: vi.fn((eventName: string, cb: typeof handler) => {
			expect(eventName).toBe("session_before_compact");
			handler = cb;
		}),
		appendEntry: vi.fn(),
	};
	const runtime = {
		config: {
			observationsPoolMaxTokens: args.observationsPoolMaxTokens ?? 20_000,
		},
		compactHookInFlight: args.compactHookInFlight ?? false,
		observerPromise: new Promise(() => {}),
		resolveModel: vi.fn(() => {
			throw new Error("resolveModel must not be called");
		}),
		ensureConfig: vi.fn(),
	};
	registerCompactionHook(pi as any, runtime as any);
	if (!handler) throw new Error("compaction handler was not registered");
	const ctx = {
		cwd: "/tmp/project",
		hasUI: true,
		ui: { notify: vi.fn() },
		sessionManager: { getBranch: vi.fn(() => args.entries) },
	};
	const run = (firstKeptEntryId = args.entries.at(-1)?.id ?? "missing") =>
		handler!(
			{
				preparation: { firstKeptEntryId, tokensBefore: 123 },
				branchEntries: args.entries,
				signal: undefined,
			},
			ctx,
		);
	return { pi, runtime, ctx, run };
}

describe("V3 compaction hook", () => {
	it("delegates to native compaction when there is no V3 memory", async () => {
		const entries = [textCustomMessage("raw-1", "aaaa")];
		const { run, runtime, pi } = setup({ entries });

		const result = await run("raw-1");

		expect(result).toBeUndefined();
		expect(runtime.resolveModel).not.toHaveBeenCalled();
		expect(pi.appendEntry).not.toHaveBeenCalled();
		expect(runtime.compactHookInFlight).toBe(false);
	});

	it("first compaction is a full fold writing covered observations and reflections", async () => {
		const obs1 = observation("aaaaaaaaaaaa", { sourceEntryIds: ["raw-1"], tokenCount: 10 });
		const ref1 = reflection("eeeeeeeeeeee", ["aaaaaaaaaaaa"]);
		const entries = [
			textCustomMessage("raw-1", "aaaa"),
			observationsRecordedEntry("om-aaaaaaaaaaaa", { observations: [obs1], coversUpToId: "raw-1" }),
			reflectionsRecordedEntry("om-eeeeeeeeeeee", { reflections: [ref1], coversUpToId: "raw-1" }),
		];
		const { run } = setup({ entries, observationsPoolMaxTokens: 100 });

		const result = (await run("raw-1")) as any;

		expect(result.compaction.details.fullFold).toBe(true);
		expect(result.compaction.details.observations.map((obs: any) => obs.id)).toEqual(["aaaaaaaaaaaa"]);
		expect(result.compaction.details.reflections.map((ref: any) => ref.id)).toEqual(["eeeeeeeeeeee"]);
		expect(result.compaction.summary).toContain("## Reflections");
		expect(result.compaction.summary).toContain("## Observations");
	});

	it("writes a full V3 projection applying new reflections and drops through the fold boundary", async () => {
		const obs1 = observation("aaaaaaaaaaaa", { tokenCount: 5 });
		const obs2 = observation("bbbbbbbbbbbb", { tokenCount: 5 });
		const ref1 = reflection("eeeeeeeeeeee", ["aaaaaaaaaaaa"]);
		const ref2 = reflection("ffffffffffff", ["bbbbbbbbbbbb"]);
		const entries = [
			textCustomMessage("raw-1", "aaaa"),
			observationsRecordedEntry("om-aaaaaaaaaaaa", { observations: [obs1], coversUpToId: "raw-1" }),
			reflectionsRecordedEntry("om-eeeeeeeeeeee", { reflections: [ref1], coversUpToId: "raw-1" }),
			compactionEntry("cmp-full", {
				firstKeptEntryId: "raw-1",
				details: memoryDetails({ fullFold: true, observations: [obs1], reflections: [ref1] }),
			}),
			textCustomMessage("raw-2", "bbbb"),
			observationsRecordedEntry("om-bbbbbbbbbbbb", { observations: [obs2], coversUpToId: "raw-2" }),
			reflectionsRecordedEntry("om-ffffffffffff", { reflections: [ref2], coversUpToId: "raw-2" }),
			observationsDroppedEntry("om-drop-2", { observationIds: ["aaaaaaaaaaaa"], coversUpToId: "raw-2" }),
		];
		const { run } = setup({ entries, observationsPoolMaxTokens: 100 });

		const result = (await run("raw-2")) as any;

		expect(result.compaction.details).toMatchObject({ type: "amnesia.folded", version: 1, fullFold: true });
		expect(result.compaction.details.observations.map((obs: any) => obs.id)).toEqual(["bbbbbbbbbbbb"]);
		expect(result.compaction.details.reflections.map((ref: any) => ref.id)).toEqual(["eeeeeeeeeeee", "ffffffffffff"]);
		expect(result.compaction.summary).toContain("## Reflections\n[eeeeeeeeeeee]");
		expect(result.compaction.summary).toContain("## Observations");
	});

	it("writes a full V3 projection regardless of observation pool pressure", async () => {
		const obs1 = observation("aaaaaaaaaaaa", { tokenCount: 80 });
		const obs2 = observation("bbbbbbbbbbbb", { tokenCount: 30 });
		const ref1 = reflection("eeeeeeeeeeee", ["aaaaaaaaaaaa"]);
		const ref2 = reflection("ffffffffffff", ["bbbbbbbbbbbb"]);
		const entries = [
			textCustomMessage("raw-1", "aaaa"),
			observationsRecordedEntry("om-aaaaaaaaaaaa", { observations: [obs1], coversUpToId: "raw-1" }),
			reflectionsRecordedEntry("om-eeeeeeeeeeee", { reflections: [ref1], coversUpToId: "raw-1" }),
			compactionEntry("cmp-full", {
				firstKeptEntryId: "raw-1",
				details: memoryDetails({ fullFold: true, observations: [obs1], reflections: [ref1] }),
			}),
			textCustomMessage("raw-2", "bbbb"),
			observationsRecordedEntry("om-bbbbbbbbbbbb", { observations: [obs2], coversUpToId: "raw-2" }),
			reflectionsRecordedEntry("om-ffffffffffff", { reflections: [ref2], coversUpToId: "raw-2" }),
			observationsDroppedEntry("om-drop-2", { observationIds: ["aaaaaaaaaaaa"], coversUpToId: "raw-2" }),
		];
		const { run } = setup({ entries, observationsPoolMaxTokens: 100 });

		const result = (await run("raw-2")) as any;

		expect(result.compaction.details.fullFold).toBe(true);
		expect(result.compaction.details.observations.map((obs: any) => obs.id)).toEqual(["bbbbbbbbbbbb"]);
		expect(result.compaction.details.reflections.map((ref: any) => ref.id)).toEqual(["eeeeeeeeeeee", "ffffffffffff"]);
	});

	it("delegates to native compaction when only old V2 memory exists", async () => {
		const entries = [
			textCustomMessage("raw-1", "aaaa"),
			oldV2ObservationEntry("v2-obs"),
			compactionEntry("cmp-v2", { firstKeptEntryId: "raw-1", details: oldV2CompactionDetails() }),
		];
		const { run } = setup({ entries });

		const result = await run("cmp-v2");

		expect(result).toBeUndefined();
	});

	it("does not wait for worker promises or call model resolution", async () => {
		const entries = [textCustomMessage("raw-1", "aaaa")];
		const { run, runtime } = setup({ entries });

		const result = await Promise.race([
			run("raw-1"),
			new Promise((_, reject) => setTimeout(() => reject(new Error("timed out")), 50)),
		]);

		expect(result).toBeUndefined();
		expect(runtime.resolveModel).not.toHaveBeenCalled();
	});

	it("cancels duplicate in-flight compaction and notifies the UI", async () => {
		const entries = [textCustomMessage("raw-1", "aaaa")];
		const { run, ctx } = setup({ entries, compactHookInFlight: true });

		await expect(run("raw-1")).resolves.toEqual({ cancel: true });
		expect(ctx.ui.notify).toHaveBeenCalledWith(
			"Amnesia: another compaction is already in progress; cancelling duplicate",
			"warning",
		);
	});

	it("omits pinned reflections from the rendered summary while preserving them in compaction details", async () => {
		const obs1 = observation("aaaaaaaaaaaa", { sourceEntryIds: ["raw-1"], tokenCount: 10 });
		const pinnedRef = reflection("eeeeeeeeeeee", ["aaaaaaaaaaaa"], { content: "Always deploy via canary." });
		const unpinnedRef = reflection("ffffffffffff", ["aaaaaaaaaaaa"], { content: "Vitest runs unit tests." });
		const entries: TestEntry[] = [
			textCustomMessage("raw-1", "aaaa"),
			observationsRecordedEntry("om-obs-1", { observations: [obs1], coversUpToId: "raw-1" }),
			reflectionsRecordedEntry("om-ref-1", { reflections: [pinnedRef, unpinnedRef], coversUpToId: "raw-1" }),
			{
				type: "custom",
				id: "wc-pin-1",
				customType: AMNESIA_WORKING_CONTEXT_UPDATED,
				data: {
					author: "curator",
					coversUpToId: "raw-1",
					edits: [
						{
							kind: "add",
							block: "project",
							lineId: lineIdForContent("project", pinnedRef.content),
							content: pinnedRef.content,
							sourceReflectionId: pinnedRef.id,
							timestamp: "2026-12-25 21:40",
						},
					],
				},
			} as unknown as TestEntry,
		];
		const { run } = setup({ entries, observationsPoolMaxTokens: 100 });

		const result = (await run("raw-1")) as any;

		// Ledger checkpoint still retains every active reflection.
		expect(result.compaction.details.reflections.map((r: any) => r.id)).toEqual(["eeeeeeeeeeee", "ffffffffffff"]);
		// Rendered summary omits the pinned reflection to avoid duplicating `<amnesia_project>`.
		expect(result.compaction.summary).not.toContain("Always deploy via canary.");
		expect(result.compaction.summary).toContain("Vitest runs unit tests.");
		expect(result.compaction.summary).toContain("## Observations");
	});

	it("falls back to rendering pinned reflections if omitting them would leave an empty summary", async () => {
		const obs1 = observation("aaaaaaaaaaaa", { sourceEntryIds: ["raw-1"], tokenCount: 10 });
		const pinnedRef = reflection("eeeeeeeeeeee", ["aaaaaaaaaaaa"], { content: "Always deploy via canary." });
		const entries: TestEntry[] = [
			textCustomMessage("raw-1", "aaaa"),
			observationsRecordedEntry("om-obs-1", { observations: [obs1], coversUpToId: "raw-1" }),
			reflectionsRecordedEntry("om-ref-1", { reflections: [pinnedRef], coversUpToId: "raw-1" }),
			observationsDroppedEntry("om-drop-1", { observationIds: ["aaaaaaaaaaaa"], coversUpToId: "raw-1" }),
			{
				type: "custom",
				id: "wc-pin-1",
				customType: AMNESIA_WORKING_CONTEXT_UPDATED,
				data: {
					author: "curator",
					coversUpToId: "raw-1",
					edits: [
						{
							kind: "add",
							block: "project",
							lineId: lineIdForContent("project", pinnedRef.content),
							content: pinnedRef.content,
							sourceReflectionId: pinnedRef.id,
							timestamp: "2026-12-25 21:40",
						},
					],
				},
			} as unknown as TestEntry,
		];
		const { run } = setup({ entries, observationsPoolMaxTokens: 100 });

		const result = (await run("raw-1")) as any;

		expect(result?.compaction?.summary).toContain("Always deploy via canary.");
	});
});
