import { beforeEach, describe, expect, it, vi } from "vitest";

const mockAgents = vi.hoisted(() => ({
	runObserver: vi.fn(),
	runReflector: vi.fn(),
}));

vi.mock("../src/agents/observer/agent.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../src/agents/observer/agent.js")>()),
	runObserver: mockAgents.runObserver,
}));

vi.mock("../src/agents/reflector/agent.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../src/agents/reflector/agent.js")>()),
	runReflector: mockAgents.runReflector,
}));

import { registerCompactionHook } from "../src/hooks/compaction-hook.js";
import {
	AMNESIA_OBSERVATIONS_DROPPED,
	AMNESIA_OBSERVATIONS_RECORDED,
	AMNESIA_REFLECTIONS_RECORDED,
	AMNESIA_REFLECTIONS_SUPERSEDED,
	type Entry,
	hasUnreflectedCorrection,
} from "../src/session-ledger/index.js";
import {
	observation,
	observationsRecordedEntry,
	rawMessage,
	reflection,
	reflectionsRecordedEntry,
	reflectionsSupersededEntry,
	type TestEntry,
} from "./fixtures/session.js";

function assistantMessage(id: string, text = `assistant ${id}`): TestEntry {
	return rawMessage(id, text, {
		message: { role: "assistant", content: [{ type: "text", text }], stopReason: "end_turn" },
	});
}

type CompactionOutcome = {
	compaction?: {
		summary: string;
		firstKeptEntryId: string;
		details: { reflections: Array<{ id: string }> };
	};
};

function setup(args: { entries: TestEntry[]; consolidationInFlight?: boolean; resolveOk?: boolean }) {
	const branch: TestEntry[] = [...args.entries];
	let nextId = 0;
	let handler: ((event: unknown, ctx: unknown) => Promise<unknown>) | undefined;
	const pi = {
		on: vi.fn((event: string, fn: (event: unknown, ctx: unknown) => Promise<unknown>) => {
			if (event === "session_before_compact") handler = fn;
		}),
		appendEntry: vi.fn((customType: string, data: unknown) => {
			branch.push({
				type: "custom",
				id: `appended-${++nextId}`,
				parentId: branch.at(-1)?.id ?? null,
				timestamp: "2026-05-02T10:00:00.000Z",
				customType,
				data,
			});
		}),
	};
	const runtime = {
		config: {
			observationsPoolMaxTokens: 20_000,
			compactionMaxRetainedTokens: 8_000,
			compactionSummaryMaxTokens: 8_000,
			compactionCatchUpMaxChunks: 2,
			observerChunkMaxTokens: 4_000,
			workerMemoryMaxTokens: 16_000,
			agentMaxTurns: 3,
			agentMaxTokens: 4_000,
			showWorkerNotifications: true,
		},
		compactHookInFlight: false,
		consolidationInFlight: args.consolidationInFlight ?? false,
		resolveFailureNotified: false,
		resolveModel: vi.fn(async () =>
			args.resolveOk === false
				? { ok: false, reason: "no memory model" }
				: { ok: true, model: { provider: "p", id: "m", contextWindow: 65536 }, apiKey: "k" },
		),
		ensureConfig: vi.fn(),
	};
	registerCompactionHook(pi as never, runtime as never);
	if (!handler) throw new Error("compaction handler not registered");
	const ctx = {
		cwd: "/tmp/test",
		hasUI: true,
		ui: { notify: vi.fn() },
		model: { contextWindow: 128_000 },
		modelRegistry: {},
		sessionManager: { getBranch: vi.fn(() => branch) },
	};
	const run = (firstKeptEntryId: string, signal?: AbortSignal) =>
		handler?.(
			{ preparation: { firstKeptEntryId, tokensBefore: 100 }, branchEntries: branch, signal },
			ctx,
		) as Promise<CompactionOutcome>;
	return { run, pi, runtime, ctx, branch };
}

beforeEach(() => {
	mockAgents.runObserver.mockReset();
	mockAgents.runReflector.mockReset();
});

describe("hasUnreflectedCorrection (D-24)", () => {
	it("returns true only when a correction-tagged observation sits after the reflection frontier", () => {
		const obsNormal = observation("aaaaaaaaaaaa", { sourceEntryIds: ["u0"] });
		const obsCorrection = { ...observation("bbbbbbbbbbbb", { sourceEntryIds: ["u1"] }), tags: ["correction" as const] };
		const ref1 = reflection("eeeeeeeeeeee", ["aaaaaaaaaaaa"]);

		const noCorrection = [
			rawMessage("u0", "hello"),
			observationsRecordedEntry("obs-0", { observations: [obsNormal], coversUpToId: "u0" }),
		] as Entry[];
		expect(hasUnreflectedCorrection(noCorrection)).toBe(false);

		const unreflected = [
			...noCorrection,
			reflectionsRecordedEntry("ref-0", { reflections: [ref1], coversUpToId: "u0" }),
			rawMessage("u1", "actually Postgres 16"),
			observationsRecordedEntry("obs-1", { observations: [obsCorrection], coversUpToId: "u1" }),
		] as Entry[];
		expect(hasUnreflectedCorrection(unreflected)).toBe(true);

		const coveredBySupersession = [
			...unreflected,
			reflectionsSupersededEntry("sup-1", {
				supersessions: [{ supersededId: "eeeeeeeeeeee" }],
				coversUpToId: "u1",
			}),
		] as Entry[];
		expect(hasUnreflectedCorrection(coveredBySupersession)).toBe(false);
	});
});

describe("compaction correction gate (D-24)", () => {
	it("runs reflector before rendering compaction summary so superseded reflections are hidden", async () => {
		const obs0 = observation("aaaaaaaaaaaa", { sourceEntryIds: ["u0"], content: "Database is SQLite." });
		const obsCorrection = {
			...observation("bbbbbbbbbbbb", { sourceEntryIds: ["u1"], content: "User corrected database to Postgres 16." }),
			tags: ["correction" as const],
		};
		const oldRef = reflection("111111111111", ["aaaaaaaaaaaa"], { content: "Database is SQLite." });
		const newRef = reflection("222222222222", ["bbbbbbbbbbbb"], { content: "Database is Postgres 16." });

		const entries = [
			rawMessage("u0", "Use SQLite."),
			assistantMessage("a0"),
			observationsRecordedEntry("obs-0", { observations: [obs0], coversUpToId: "a0" }),
			reflectionsRecordedEntry("ref-0", { reflections: [oldRef], coversUpToId: "a0" }),
			rawMessage("u1", "No, switch to Postgres 16."),
			assistantMessage("a1"),
			observationsRecordedEntry("obs-1", { observations: [obsCorrection], coversUpToId: "a1" }),
			rawMessage("u2", "continue"),
		];
		mockAgents.runReflector.mockResolvedValueOnce({
			reflections: [newRef],
			supersessions: [{ supersededId: "111111111111", replacedById: "222222222222", reason: "user switched" }],
			proposedObservationDropIds: [obsCorrection.id],
		});

		const { run, pi } = setup({ entries });
		const result = await run("u2");

		expect(mockAgents.runReflector).toHaveBeenCalledTimes(1);
		expect(mockAgents.runReflector.mock.calls[0][0]).not.toHaveProperty("maxObservationDrops");
		expect(pi.appendEntry).not.toHaveBeenCalledWith(AMNESIA_OBSERVATIONS_DROPPED, expect.anything());
		expect(pi.appendEntry).toHaveBeenCalledWith(AMNESIA_REFLECTIONS_RECORDED, {
			reflections: [newRef],
			coversUpToId: "a1",
		});
		expect(pi.appendEntry).toHaveBeenCalledWith(AMNESIA_REFLECTIONS_SUPERSEDED, {
			supersessions: [{ supersededId: "111111111111", replacedById: "222222222222", reason: "user switched" }],
			coversUpToId: "a1",
		});
		expect(result.compaction?.details.reflections.map((r) => r.id)).toEqual(["222222222222"]);
		expect(result.compaction?.summary).toContain("[222222222222] Database is Postgres 16.");
		expect(result.compaction?.summary).not.toContain("[111111111111]");
	});

	it("skips the gate when no correction exists, when consolidation is in flight, or when aborted", async () => {
		const obs0 = observation("aaaaaaaaaaaa", { sourceEntryIds: ["u0"] });
		const obsCorrection = { ...observation("bbbbbbbbbbbb", { sourceEntryIds: ["u1"] }), tags: ["correction" as const] };
		const entriesWithCorrection = [
			rawMessage("u0", "u0"),
			observationsRecordedEntry("obs-0", { observations: [obs0], coversUpToId: "u0" }),
			rawMessage("u1", "u1"),
			observationsRecordedEntry("obs-1", { observations: [obsCorrection], coversUpToId: "u1" }),
			rawMessage("u2", "u2"),
		];

		// In-flight background consolidation
		const inFlight = setup({ entries: entriesWithCorrection, consolidationInFlight: true });
		await inFlight.run("u2");
		expect(mockAgents.runReflector).not.toHaveBeenCalled();

		// Pre-aborted signal
		const aborted = new AbortController();
		aborted.abort();
		const abortRun = setup({ entries: entriesWithCorrection });
		await abortRun.run("u2", aborted.signal);
		expect(mockAgents.runReflector).not.toHaveBeenCalled();
	});

	it("warns and still compacts cleanly when the pre-compaction reflector fails", async () => {
		const obsCorrection = { ...observation("bbbbbbbbbbbb", { sourceEntryIds: ["u0"] }), tags: ["correction" as const] };
		const entries = [
			rawMessage("u0", "correction"),
			observationsRecordedEntry("obs-0", { observations: [obsCorrection], coversUpToId: "u0" }),
			rawMessage("u1", "next"),
		];
		mockAgents.runReflector.mockRejectedValueOnce(new Error("reflector unavailable"));

		const { run, ctx } = setup({ entries });
		const result = await run("u1");

		expect(ctx.ui.notify).toHaveBeenCalledWith(
			expect.stringContaining("pre-compaction reflector failed: reflector unavailable"),
			"warning",
		);
		expect(result.compaction?.firstKeptEntryId).toBe("u1");
	});

	it("fires after synchronous observer catch-up records a correction-tagged observation", async () => {
		const obs0 = observation("aaaaaaaaaaaa", { sourceEntryIds: ["u0"], content: "Database is SQLite." });
		const obsCorrection = {
			...observation("bbbbbbbbbbbb", { sourceEntryIds: ["u1"], content: "Switched to Postgres 16." }),
			tags: ["correction" as const],
		};
		const oldRef = reflection("111111111111", ["aaaaaaaaaaaa"], { content: "Database is SQLite." });
		const newRef = reflection("222222222222", ["bbbbbbbbbbbb"], { content: "Switched to Postgres 16." });
		const entries = [
			rawMessage("u0", "Use SQLite."),
			observationsRecordedEntry("obs-0", { observations: [obs0], coversUpToId: "u0" }),
			reflectionsRecordedEntry("ref-0", { reflections: [oldRef], coversUpToId: "u0" }),
			rawMessage("u1", "Actually switch to Postgres 16."),
			rawMessage("u2", "continue"),
		];
		mockAgents.runObserver.mockResolvedValueOnce([obsCorrection]);
		mockAgents.runReflector.mockResolvedValueOnce({
			reflections: [newRef],
			supersessions: [{ supersededId: "111111111111", replacedById: "222222222222" }],
		});

		const { run, pi } = setup({ entries });
		const result = await run("u2");

		expect(pi.appendEntry).toHaveBeenCalledWith(AMNESIA_OBSERVATIONS_RECORDED, {
			observations: [obsCorrection],
			coversUpToId: "u1",
		});
		expect(mockAgents.runReflector).toHaveBeenCalledTimes(1);
		expect(result.compaction?.details.reflections.map((r) => r.id)).toEqual(["222222222222"]);
	});
});

it("distills ordinary observations before a default-mode compaction and prunes after the covering reflection", async () => {
	const observed = observation("aaaaaaaaaaaa", {
		sourceEntryIds: ["u0"],
		content: "Use the signed probe.",
		tokenCount: 400,
	});
	const durable = reflection("111111111111", [observed.id], { content: "The signed probe is required." });
	const { run, pi, runtime } = setup({
		entries: [
			rawMessage("u0", "Use the signed probe."),
			observationsRecordedEntry("obs-0", { observations: [observed], coversUpToId: "u0" }),
			rawMessage("u1", "Continue."),
		],
	});
	Object.assign(runtime.config, { reflectAfterTokens: 0, observationsPoolTargetTokens: 1 });
	mockAgents.runReflector.mockResolvedValueOnce({
		reflections: [durable],
		supersessions: [],
		proposedObservationDropIds: [observed.id],
	});
	const result = await run("u1");
	expect(mockAgents.runReflector).toHaveBeenCalledTimes(1);
	expect(pi.appendEntry.mock.calls.map(([type]) => type)).toEqual([
		AMNESIA_REFLECTIONS_RECORDED,
		AMNESIA_OBSERVATIONS_DROPPED,
	]);
	expect(result.compaction?.summary).toContain("The signed probe is required.");
});

it("records runtime.lastReflectorError and flattens multi-line pre-compaction reflector errors", async () => {
	const observed = observation("aaaaaaaaaaaa", { sourceEntryIds: ["u0"] });
	const { run, runtime, ctx } = setup({
		entries: [
			rawMessage("u0", "Use the signed probe."),
			observationsRecordedEntry("obs-0", { observations: [observed], coversUpToId: "u0" }),
			rawMessage("u1", "Continue."),
		],
	});
	Object.assign(runtime.config, { reflectAfterTokens: 0 });
	mockAgents.runReflector.mockRejectedValueOnce(new Error('gateway 502\n{\n  "error": "upstream down"\n}'));

	await run("u1");

	expect((runtime as { lastReflectorError?: string }).lastReflectorError).toContain("gateway 502");
	const warningCall = ctx.ui.notify.mock.calls.find(([, level]) => level === "warning");
	expect(warningCall?.[0]).toContain("Amnesia: pre-compaction reflector failed: gateway 502");
	expect(warningCall?.[0]).not.toContain("\n");
});

it("refreshes the branch when a pre-compaction reflector emits only working-context edits so unpinned reflections appear in the summary", async () => {
	const observed = observation("aaaaaaaaaaaa", { sourceEntryIds: ["u0"], content: "Rule A." });
	const active = reflection("111111111111", [observed.id], { content: "Rule A stays active." });
	const pinnedLine = {
		kind: "add" as const,
		block: "project" as const,
		lineId: "a1b2c3d4",
		content: active.content,
		sourceReflectionId: active.id,
		timestamp: "2026-12-17 12:00",
	};
	const { run, runtime } = setup({
		entries: [
			rawMessage("u0", "Rule A."),
			observationsRecordedEntry("obs-0", { observations: [observed], coversUpToId: "u0" }),
			reflectionsRecordedEntry("ref-0", { reflections: [active], coversUpToId: "u0" }),
			{
				type: "custom",
				id: "wc-0",
				customType: "amnesia.working_context.updated",
				data: { author: "curator", edits: [pinnedLine] },
			},
			rawMessage("u1", "Unpin Rule A."),
			observationsRecordedEntry("obs-1", {
				observations: [observation("bbbbbbbbbbbb", { sourceEntryIds: ["u1"], content: "Unpin Rule A." })],
				coversUpToId: "u1",
			}),
			rawMessage("u2", "Continue."),
		],
	});
	Object.assign(runtime.config, { reflectAfterTokens: 0 });
	mockAgents.runReflector.mockResolvedValueOnce({
		reflections: [],
		supersessions: [],
		workingContextEdits: [
			{
				kind: "retire",
				block: "project",
				lineId: "a1b2c3d4",
				timestamp: "2026-12-17 13:00",
				reason: "unpinned by reflector",
			},
		],
	});

	const result = await run("u2");
	expect(result.compaction?.summary).toContain("[111111111111] Rule A stays active.");
});
