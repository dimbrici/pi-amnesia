import { describe, expect, it } from "vitest";
import piAmnesia from "../src/index.js";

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

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach } from "vitest";
import { ARCHIVE_READ_CHARS } from "../src/archive/storage.js";
import { createArchiveSaveTool, createArchiveSearchTool } from "../src/tools/archive.js";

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
	it("saves and searches across newly created tool instances", async () => {
		const saved = await save({ id: "rollout", title: "Rollout decision", content: "Use signed_probe with port 1700." });
		expect(saved.details).toMatchObject({ status: "saved", id: "rollout", indexUpdated: true });
		const found = await search({ query: "SIGNED_PROBE" });
		expect(text(found)).toContain("[rollout] Rollout decision");
		expect(found.details).toMatchObject({ status: "searched", more: false });
		const exact = await search({ id: "rollout" });
		expect(text(exact)).toBe("Archive [rollout] Rollout decision\n\nUse signed_probe with port 1700.");
	});

	it("pages exact content with reusable offsets and returns the final page without a trailer", async () => {
		const content = `${"a".repeat(ARCHIVE_READ_CHARS)}FINAL exact text\n`;
		await save({ id: "handoff", title: "Handoff", content });
		const first = await search({ id: "handoff" });
		expect(first.details).toMatchObject({ status: "found", offset: 0, nextOffset: ARCHIVE_READ_CHARS });
		expect(text(first)).not.toContain("FINAL exact text");
		expect(text(first)).toContain(`offset=${ARCHIVE_READ_CHARS}`);
		const last = await search({ id: "handoff", offset: ARCHIVE_READ_CHARS });
		expect(text(last)).toBe("Archive [handoff] Handoff\n\nFINAL exact text\n");
		expect(last.details).toMatchObject({ status: "found", nextOffset: undefined });
	});

	it("distinguishes no matches and missing ids without creating pages", async () => {
		expect(text(await search({ query: "missing" }))).toBe("archive_search: no matching pages in this project");
		expect(text(await search({ id: "missing" }))).toBe("archive_search: no page missing in this project");
	});

	it.each([
		[{}, "either query or id"],
		[{ query: "needle", id: "page" }, "either query or id"],
		[{ query: "needle", offset: 0 }, "offset requires id"],
		[{ query: " " }, "query must"],
		[{ id: "../outside" }, "id must"],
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
