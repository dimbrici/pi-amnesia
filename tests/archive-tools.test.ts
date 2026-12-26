import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ARCHIVE_READ_CHARS } from "../src/archive/storage.js";
import piAmnesia from "../src/index.js";
import { createArchiveSaveTool, createArchiveSearchTool } from "../src/tools/archive.js";

describe("project archive tools", () => {
	it("registers model-owned save and search tools beside current-session recall", () => {
		const names: string[] = [];
		piAmnesia({
			on: () => () => {},
			registerCommand: () => {},
			registerTool: (tool: { name: string }) => names.push(tool.name),
		} as never);
		expect(names).toContain("archive_save");
		expect(names).toContain("archive_search");
		expect(names).toContain("recall");
	});
});

let project: string;
beforeEach(() => {
	project = mkdtempSync(join(tmpdir(), "amnesia-archive-tool-"));
});
afterEach(() => {
	rmSync(project, { recursive: true, force: true });
});

const save = (params: Parameters<ReturnType<typeof createArchiveSaveTool>["execute"]>[1]) =>
	createArchiveSaveTool().execute("archive-test", params, undefined, undefined, { cwd: project } as never);
const search = (params: Parameters<ReturnType<typeof createArchiveSearchTool>["execute"]>[1]) =>
	createArchiveSearchTool().execute("archive-test", params, undefined, undefined, { cwd: project } as never);
const text = (result: { content: { type: string; text?: string }[] }) =>
	result.content.map((block) => block.text ?? "").join("\n");

describe("archive tool caller contract", () => {
	it("saves, lists, and searches across newly created tool instances", async () => {
		expect(text(await search({ list: true }))).toBe("archive_search: no saved pages in this project");
		const saved = await save({ id: "rollout", title: "Rollout decision", content: "Use signed_probe with port 1700." });
		expect(saved.details).toMatchObject({ status: "saved", id: "rollout", indexUpdated: true });
		const listed = await search({ list: true });
		expect(listed.details).toMatchObject({ status: "listed", more: false });
		expect(text(listed)).toContain("[rollout] Rollout decision");
		const found = await search({ query: "SIGNED_PROBE" });
		expect(text(found)).toContain("[rollout] Rollout decision");
		expect(found.details).toMatchObject({ status: "searched", more: false });
		const exact = await search({ id: "rollout" });
		expect(exact.details).toMatchObject({ status: "found", id: "rollout" });
		expect(typeof (exact.details as { savedAt?: string }).savedAt).toBe("string");
		expect(text(exact)).toMatch(
			/^Archive \[rollout\] Rollout decision \(saved \d{4}-\d{2}-\d{2}\)\n\nUse signed_probe with port 1700\.$/,
		);
	});

	it("pages exact content with reusable offsets and returns the final page without a trailer", async () => {
		const content = `${"a".repeat(ARCHIVE_READ_CHARS)}FINAL exact text\n`;
		await save({ id: "handoff", title: "Handoff", content });
		const first = await search({ id: "handoff" });
		expect(first.details).toMatchObject({ status: "found", offset: 0, nextOffset: ARCHIVE_READ_CHARS });
		expect(text(first)).not.toContain("FINAL exact text");
		expect(text(first)).toContain(`offset=${ARCHIVE_READ_CHARS}`);
		const last = await search({ id: "handoff", offset: ARCHIVE_READ_CHARS });
		expect(text(last)).toMatch(/^Archive \[handoff\] Handoff \(saved \d{4}-\d{2}-\d{2}\)\n\nFINAL exact text\n$/);
		expect(last.details).toMatchObject({ status: "found", nextOffset: undefined });
	});

	it("reads a manually edited empty-body page cleanly at offset 0", async () => {
		await save({ id: "seed", title: "Seed", content: "seed" });
		writeFileSync(join(project, ".pi/amnesia/archive/empty.md"), "# Empty Page\n\n");
		const res = await search({ id: "empty" });
		expect(res.details).toMatchObject({ status: "found", id: "empty", offset: 0, nextOffset: undefined });
		expect(text(res)).toMatch(/^Archive \[empty\] Empty Page \(saved \d{4}-\d{2}-\d{2}\)\n\n$/);
	});

	it("distinguishes no matches and missing ids without creating pages", async () => {
		expect(text(await search({ query: "missing" }))).toBe("archive_search: no matching pages in this project");
		expect(text(await search({ id: "missing" }))).toBe("archive_search: no page missing in this project");
	});

	it.each([
		[{}, "exactly one of query, id, or list=true"],
		[{ query: "needle", id: "page" }, "exactly one of query, id, or list=true"],
		[{ query: "needle", list: true }, "exactly one of query, id, or list=true"],
		[{ query: "needle", offset: 0 }, "offset requires id"],
		[{ list: true, offset: 0 }, "offset requires id"],
		[{ query: " " }, "query must"],
		[{ id: "../outside" }, "id must"],
		[{ id: "index" }, "reserved"],
		[{ id: "page", offset: -1 }, "non-negative integer"],
	])("rejects invalid requests %j", async (params, reason) => {
		const result = await search(params as never);
		expect(result).toHaveProperty("isError", true);
		expect(text(result)).toContain(reason);
	});

	it("rejects an offset past the page without returning unrelated content", async () => {
		await save({ id: "short", title: "Short", content: "body" });
		expect(text(await search({ id: "short", offset: 4 }))).toContain("offset is past the end");
	});

	it("returns a tool error for an invalid save", async () => {
		const result = await save({ id: "../escape", title: "Escaped", content: "no" });
		expect(result).toHaveProperty("isError", true);
		expect(result.details).toEqual({ status: "error" });
	});
});
