import { describe, expect, it, vi } from "vitest";

import { DEFAULTS } from "../src/config.js";
import { registerCompactionHook } from "../src/hooks/compaction-hook.js";
import { mergeFileLists } from "../src/session-ledger/file-ops.js";
import { renderSummaryWithBudget } from "../src/session-ledger/render-summary.js";
import {
	compactionEntry,
	memoryDetails,
	observation,
	observationsRecordedEntry,
	rawMessage,
	type TestEntry,
} from "./fixtures/session.js";

const tokens = (text: string) => Math.ceil(text.length / 4);

function runHook(
	entries: TestEntry[],
	firstKeptEntryId: string,
	fileOps?: unknown,
	config: Record<string, unknown> = {},
) {
	let handler: ((event: unknown, ctx: unknown) => Promise<unknown>) | undefined;
	const pi = {
		on: vi.fn((_n: string, cb: typeof handler) => {
			handler = cb;
		}),
		appendEntry: vi.fn(),
	};
	const runtime = {
		config: { ...DEFAULTS, ...config },
		compactHookInFlight: false,
		consolidationInFlight: false,
		ensureConfig: vi.fn(),
		resolveModel: vi.fn(async () => ({ ok: false, reason: "no memory model configured" })),
	};
	registerCompactionHook(pi as never, runtime as never);
	const ctx = { cwd: "/tmp", hasUI: false, ui: { notify: vi.fn() }, sessionManager: { getBranch: () => entries } };
	return handler?.(
		{ preparation: { firstKeptEntryId, tokensBefore: 1, fileOps }, branchEntries: entries, signal: undefined },
		ctx,
	) as Promise<{ compaction: { summary: string; details: Record<string, unknown> } } | undefined>;
}

function branch(extra: TestEntry[] = []): TestEntry[] {
	const obs = observation("aaaaaaaaaaaa", { content: "user asked to refactor the parser", sourceEntryIds: ["u1"] });
	return [
		...extra,
		rawMessage("u1", "refactor ".repeat(50)),
		rawMessage("a1", "x", { message: { role: "assistant", content: [{ type: "text", text: "ok ".repeat(50) }] } }),
		observationsRecordedEntry("om-0", { observations: [obs], coversUpToId: "a1" }),
		rawMessage("u2", "next ".repeat(50)),
	];
}

describe("mergeFileLists (mirrors Pi's computeFileLists)", () => {
	it("sorts, and keeps modified files out of the read-only list", () => {
		const lists = mergeFileLists(
			{ read: new Set(["b.ts", "a.ts", "c.ts"]), written: new Set(["z.ts"]), edited: new Set(["c.ts"]) },
			{ readFiles: [], modifiedFiles: [] },
		);
		expect(lists).toEqual({ readFiles: ["a.ts", "b.ts"], modifiedFiles: ["c.ts", "z.ts"] });
	});

	it("carries the previous lists forward and promotes a previously read file that is now modified", () => {
		const lists = mergeFileLists(
			{ read: new Set(), written: new Set(), edited: new Set(["old-read.ts"]) },
			{ readFiles: ["old-read.ts", "kept.ts"], modifiedFiles: ["old-mod.ts"] },
		);
		expect(lists).toEqual({ readFiles: ["kept.ts"], modifiedFiles: ["old-mod.ts", "old-read.ts"] });
	});

	it("tolerates a missing fileOps", () => {
		expect(mergeFileLists(undefined, { readFiles: ["a"], modifiedFiles: [] })).toEqual({
			readFiles: ["a"],
			modifiedFiles: [],
		});
	});
});

describe("compaction hook file lists", () => {
	it("renders Pi's file lists in the summary and stores them in details in Pi's shape", async () => {
		const fileOps = {
			read: new Set(["src/a.ts", "src/b.ts"]),
			written: new Set(["src/new.ts"]),
			edited: new Set(["src/b.ts"]),
		};

		const result = await runHook(branch(), "u2", fileOps);

		expect(result?.compaction.summary).toContain("<read-files>\nsrc/a.ts\n</read-files>");
		expect(result?.compaction.summary).toContain("<modified-files>\nsrc/b.ts\nsrc/new.ts\n</modified-files>");
		expect(result?.compaction.details.readFiles).toEqual(["src/a.ts"]);
		expect(result?.compaction.details.modifiedFiles).toEqual(["src/b.ts", "src/new.ts"]);
	});

	it("carries files from the previous compaction's details", async () => {
		const previous = compactionEntry("c0", {
			firstKeptEntryId: "u1",
			details: { ...(memoryDetails() as object), readFiles: ["docs/old.md"], modifiedFiles: ["src/old.ts"] },
		});
		const fileOps = { read: new Set(["src/a.ts"]), written: new Set(), edited: new Set() };

		const result = await runHook(branch([previous]), "u2", fileOps);

		expect(result?.compaction.details.readFiles).toEqual(["docs/old.md", "src/a.ts"]);
		expect(result?.compaction.details.modifiedFiles).toEqual(["src/old.ts"]);
		expect(result?.compaction.summary).toContain("src/old.ts");
		expect(result?.compaction.summary).toContain("docs/old.md");
	});

	it("omits the file block when no files were touched", async () => {
		const result = await runHook(branch(), "u2", { read: new Set(), written: new Set(), edited: new Set() });

		expect(result?.compaction.summary).not.toContain("<read-files>");
		expect(result?.compaction.summary).not.toContain("<modified-files>");
		expect(result?.compaction.details.readFiles).toEqual([]);
	});

	it("keeps the summary within compactionSummaryMaxTokens with a very long file list, storing all files in details", async () => {
		const read = new Set(
			Array.from({ length: 500 }, (_, i) => `src/generated/module-${String(i).padStart(4, "0")}.ts`),
		);
		const edited = new Set(Array.from({ length: 200 }, (_, i) => `src/edited/file-${String(i).padStart(4, "0")}.ts`));
		const maxTokens = 1_000;

		const result = await runHook(
			branch(),
			"u2",
			{ read, written: new Set(), edited },
			{ compactionSummaryMaxTokens: maxTokens },
		);

		expect(result).toBeDefined();
		expect(tokens(result?.compaction.summary ?? "")).toBeLessThanOrEqual(maxTokens);
		expect(result?.compaction.summary).toContain("user asked to refactor the parser");
		expect(result?.compaction.summary).toMatch(/\(\d+ more files? omitted/);
		expect(result?.compaction.details.readFiles).toHaveLength(500);
		expect(result?.compaction.details.modifiedFiles).toHaveLength(200);
	});
});

describe("renderSummaryWithBudget file lists", () => {
	const obs = [
		observation("aaaaaaaaaaaa", { content: "a fact" }),
		observation("bbbbbbbbbbbb", { content: "another fact" }),
	];

	it("never exceeds the budget, whatever its size", () => {
		const files = {
			readFiles: Array.from({ length: 300 }, (_, i) => `packages/very/long/path/to/read-file-number-${i}.ts`),
			modifiedFiles: Array.from({ length: 300 }, (_, i) => `packages/very/long/path/to/modified-file-number-${i}.ts`),
		};
		for (const maxTokens of [1, 100, 300, 350, 400, 500, 800, 1_500, 4_000, 20_000]) {
			const withFiles = renderSummaryWithBudget([], obs, { maxTokens, files });
			const without = renderSummaryWithBudget([], obs, { maxTokens });
			// A budget too small for any record already overshoots without files; files must not add to it.
			expect(tokens(withFiles.text)).toBeLessThanOrEqual(Math.max(maxTokens, tokens(without.text)));
		}
	});

	it("prefers modified files over read-only files when the budget is tight", () => {
		const files = {
			readFiles: Array.from({ length: 100 }, (_, i) => `read/${i}.ts`),
			modifiedFiles: ["mod/one.ts", "mod/two.ts"],
		};
		const rendered = renderSummaryWithBudget([], obs, { maxTokens: 700, files });

		expect(rendered.files?.modifiedFiles).toEqual(["mod/one.ts", "mod/two.ts"]);
		expect(rendered.omittedFiles).toBeGreaterThan(0);
		expect(rendered.text).toContain("<modified-files>");
	});

	it("takes the file lists off the top so records keep the rest of the budget", () => {
		const files = { readFiles: Array.from({ length: 200 }, (_, i) => `r/${i}.ts`), modifiedFiles: [] };
		const rendered = renderSummaryWithBudget([], obs, { maxTokens: 1_000, files });

		expect(rendered.observations).toHaveLength(2);
	});

	it("renders every file when no budget is given", () => {
		const files = { readFiles: ["a.ts"], modifiedFiles: ["b.ts"] };
		const rendered = renderSummaryWithBudget([], obs, { files });

		expect(rendered.text).toContain("<read-files>\na.ts\n</read-files>");
		expect(rendered.text).toContain("<modified-files>\nb.ts\n</modified-files>");
		expect(rendered.omittedFiles).toBe(0);
	});

	it("renders no file section when there are no records (the hook then delegates to Pi)", () => {
		expect(renderSummaryWithBudget([], [], { files: { readFiles: ["a.ts"], modifiedFiles: [] } }).text).toBe("");
	});
});
