import { describe, expect, it, vi } from "vitest";
import { DEFAULTS } from "../src/config.js";
import { registerCompactionHook } from "../src/hooks/compaction-hook.js";
import { observation, observationsRecordedEntry, rawMessage, type TestEntry } from "./fixtures/session.js";

function runHook(entries: TestEntry[], firstKeptEntryId: string) {
	let handler: ((event: unknown, ctx: unknown) => Promise<unknown>) | undefined;
	const pi = {
		on: vi.fn((_n: string, cb: typeof handler) => {
			handler = cb;
		}),
		appendEntry: vi.fn(),
	};
	const runtime = {
		config: { ...DEFAULTS },
		compactHookInFlight: false,
		consolidationInFlight: false,
		ensureConfig: vi.fn(),
		resolveModel: vi.fn(async () => ({ ok: false, reason: "no memory model configured" })),
	};
	registerCompactionHook(pi as any, runtime as any);
	const ctx = { cwd: "/tmp", hasUI: false, ui: { notify: vi.fn() }, sessionManager: { getBranch: () => entries } };
	return handler!(
		{ preparation: { firstKeptEntryId, tokensBefore: 1 }, branchEntries: entries, signal: undefined },
		ctx,
	) as Promise<any>;
}

describe("BUG: observations of an observer chunk that straddles Pi's cut are dropped from the summary", () => {
	it("keeps the memory of discarded source entries when the covering chunk reaches past firstKeptEntryId", async () => {
		// Chunk 1 covered u1..a1. Chunk 2 covered u2..a3 (coversUpToId = a3). Pi cuts at u3, so u1..a2 leave the context.
		const first = observation("cccccccccccc", { content: "user opened the repo", sourceEntryIds: ["u1"] });
		const early = observation("aaaaaaaaaaaa", { content: "user chose Postgres over MySQL", sourceEntryIds: ["u2"] });
		const late = observation("bbbbbbbbbbbb", { content: "tests pass on CI", sourceEntryIds: ["u3"] });
		const entries = [
			rawMessage("u1", "use postgres please ".repeat(50)),
			rawMessage("a1", "ok ".repeat(50), {
				message: { role: "assistant", content: [{ type: "text", text: "ok ".repeat(50) }] },
			}),
			observationsRecordedEntry("om-0", { observations: [first], coversUpToId: "a1" }),
			rawMessage("u2", "use postgres ".repeat(50)),
			rawMessage("a2", "x", { message: { role: "assistant", content: [{ type: "text", text: "done ".repeat(50) }] } }),
			rawMessage("u3", "run tests ".repeat(50)),
			rawMessage("a3", "x", { message: { role: "assistant", content: [{ type: "text", text: "pass ".repeat(50) }] } }),
			observationsRecordedEntry("om-1", { observations: [early, late], coversUpToId: "a3" }),
		];

		const result = await runHook(entries, "u3");

		// The hook owns this compaction (it returns a summary and Pi's firstKeptEntryId)...
		expect(result?.compaction?.firstKeptEntryId).toBe("u3");
		expect(result.compaction.summary).toContain("user opened the repo");
		// ...but u2 is discarded and its only memory, observation aaaaaaaaaaaa, is not in the summary.
		expect(result.compaction.summary).toContain("user chose Postgres over MySQL");
	});
});

describe("fold boundary recorded for a straddling chunk", () => {
	it("records the coverage frontier as details.foldThroughEntryId while keeping Pi's firstKeptEntryId", async () => {
		const early = observation("aaaaaaaaaaaa", { content: "user chose Postgres over MySQL", sourceEntryIds: ["u2"] });
		const entries = [
			rawMessage("u1", "hello ".repeat(50)),
			rawMessage("u2", "use postgres ".repeat(50)),
			rawMessage("a2", "x", { message: { role: "assistant", content: [{ type: "text", text: "done ".repeat(50) }] } }),
			rawMessage("u3", "run tests ".repeat(50)),
			rawMessage("a3", "x", { message: { role: "assistant", content: [{ type: "text", text: "pass ".repeat(50) }] } }),
			observationsRecordedEntry("om-1", { observations: [early], coversUpToId: "a3" }),
		];

		const result = await runHook(entries, "u3");

		expect(result.compaction.firstKeptEntryId).toBe("u3");
		expect(result.compaction.details.foldThroughEntryId).toBe("a3");
	});

	it("keeps Pi's cut as the fold boundary when coverage stops at or before it", async () => {
		const obs = observation("aaaaaaaaaaaa", { content: "user opened the repo", sourceEntryIds: ["u1"] });
		const entries = [
			rawMessage("u1", "hello ".repeat(50)),
			rawMessage("a1", "x", { message: { role: "assistant", content: [{ type: "text", text: "ok ".repeat(50) }] } }),
			observationsRecordedEntry("om-0", { observations: [obs], coversUpToId: "a1" }),
			rawMessage("u2", "next ".repeat(50)),
		];

		const result = await runHook(entries, "u2");

		expect(result.compaction.details.foldThroughEntryId).toBe("u2");
	});
});
