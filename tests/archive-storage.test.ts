import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	hasArchivePages,
	listArchivePages,
	MAX_ARCHIVE_BYTES,
	readArchivePage,
	saveArchivePage,
	searchArchive,
} from "../src/archive/storage.js";

let project: string;
const page = {
	id: "deployment-notes",
	title: "Deployment notes",
	content: "Use signed_probe with port 1700.\nKeep this exact final newline.\n",
};
const folder = () => join(project, ".pi/amnesia/archive");

beforeEach(() => {
	project = mkdtempSync(join(tmpdir(), "amnesia-archive-"));
});
afterEach(() => {
	rmSync(project, { recursive: true, force: true });
});

describe("project archive persistence", () => {
	it("stores human-readable Markdown with an index and survives reopening", () => {
		expect(saveArchivePage(project, page)).toEqual({ page, indexUpdated: true });
		expect(readFileSync(join(folder(), `${page.id}.md`), "utf8")).toBe(`# ${page.title}\n\n${page.content}`);
		expect(readFileSync(join(folder(), "INDEX.md"), "utf8")).toContain("| deployment-notes | Deployment notes |");
		expect(readArchivePage(project, page.id)).toMatchObject(page);
		expect(readArchivePage(project, page.id)?.savedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
		expect(readdirSync(folder()).sort()).toEqual(["INDEX.md", "deployment-notes.md"]);
	});

	it("replaces a named page in full and rebuilds its index entry", () => {
		saveArchivePage(project, page);
		const replacement = { ...page, title: "Current deployment", content: "Use only blue_probe with port 1900." };
		saveArchivePage(project, replacement);
		expect(readArchivePage(project, page.id)).toMatchObject(replacement);
		expect(searchArchive(project, "signed_probe").matches).toEqual([]);
		expect(readFileSync(join(folder(), "INDEX.md"), "utf8")).not.toContain("Deployment notes");
	});

	it("keeps independent projects and caller working directories isolated", () => {
		const other = join(project, "other-project");
		mkdirSync(other);
		saveArchivePage(project, page);
		expect(readArchivePage(other, page.id)).toBeUndefined();
		expect(searchArchive(other, "signed_probe").matches).toEqual([]);
		saveArchivePage(other, { ...page, content: "Another project's private deployment." });
		expect(readArchivePage(project, page.id)).toMatchObject(page);
		expect(readArchivePage(project, page.id)?.savedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
		expect(readArchivePage(other, page.id)?.content).not.toContain("signed_probe");
	});

	it("finds pages despite a missing, stale, oversized or malformed index", () => {
		saveArchivePage(project, page);
		for (const replacement of [undefined, "# Stale index\n", "\u0000".repeat(100_000)]) {
			if (replacement === undefined) rmSync(join(folder(), "INDEX.md"));
			else writeFileSync(join(folder(), "INDEX.md"), replacement);
			expect(searchArchive(project, "signed_probe").matches.map((match) => match.id)).toEqual([page.id]);
		}
	});

	it("reports index rebuild failure without losing the durable page", () => {
		saveArchivePage(project, page);
		writeFileSync(join(folder(), "oversized.md"), "x".repeat(MAX_ARCHIVE_BYTES + 1025));
		const next = { id: "task-handoff", title: "Task handoff", content: "The next action is fixture verification." };
		expect(saveArchivePage(project, next).indexUpdated).toBe(false);
		expect(readArchivePage(project, next.id)).toMatchObject(next);
		// One oversized file must not hide healthy pages from search or list.
		expect(searchArchive(project, "fixture verification").matches.map((match) => match.id)).toEqual([next.id]);
		expect(listArchivePages(project).pages.map((entry) => entry.id)).toEqual([page.id, next.id]);
		rmSync(join(folder(), "oversized.md"));
		expect(readFileSync(join(folder(), "INDEX.md"), "utf8")).not.toContain(next.id);
		expect(saveArchivePage(project, next).indexUpdated).toBe(true);
	});

	it("handles CRLF Markdown files edited on Windows without leaking carriage returns", () => {
		saveArchivePage(project, page);
		writeFileSync(join(folder(), "win-notes.md"), "# Windows Note\r\n\r\nLine with NEEDLE_CRLF\r\nSecond line\r\n");
		const read = readArchivePage(project, "win-notes");
		expect(read).toMatchObject({
			id: "win-notes",
			title: "Windows Note",
			content: "Line with NEEDLE_CRLF\r\nSecond line\r\n",
		});
		const found = searchArchive(project, "needle_crlf");
		expect(found.matches[0]).toMatchObject({
			id: "win-notes",
			title: "Windows Note",
			excerpt: "Line with NEEDLE_CRLF",
		});
	});

	it("escapes backslashes and pipes in INDEX.md titles", () => {
		saveArchivePage(project, { id: "pipes", title: "a\\|b", content: "body" });
		expect(readFileSync(join(folder(), "INDEX.md"), "utf8")).toContain("| pipes | a\\\\\\|b |");
	});

	it("can search Markdown pages edited outside the tool", () => {
		saveArchivePage(project, page);
		writeFileSync(join(folder(), "manual.md"), "# Human note\n\nCheck E-409 before deploying.");
		expect(searchArchive(project, "e-409").matches[0]).toMatchObject({ id: "manual", title: "Human note" });
	});
});

describe("project archive validation and path boundaries", () => {
	it("reserves id 'index' so INDEX.md cannot overwrite a saved page on case-insensitive filesystems", () => {
		expect(() => saveArchivePage(project, { ...page, id: "index" })).toThrow(/reserved/);
		expect(() => readArchivePage(project, "index")).toThrow(/reserved/);
		expect(existsSync(join(project, ".pi"))).toBe(false);
	});

	it.each(["../escape", "notes/one", "UPPER", "..", "-start", "one..two", "a\u0000b", "x".repeat(81)])(
		"refuses unsafe id %j before creating archive directories",
		(id) => {
			expect(() => saveArchivePage(project, { ...page, id })).toThrow(/id must/);
			expect(() => readArchivePage(project, id)).toThrow(/id must/);
			expect(existsSync(join(project, ".pi"))).toBe(false);
		},
	);

	it.each([
		{ title: "" },
		{ title: "line\nbreak" },
		{ title: "x".repeat(161) },
		{ content: " " },
		{ content: "é".repeat(MAX_ARCHIVE_BYTES / 2 + 1) },
	])("rejects invalid or oversized page input %j", (change) => {
		expect(() => saveArchivePage(project, { ...page, ...change })).toThrow();
		expect(existsSync(join(project, ".pi"))).toBe(false);
	});

	it("accepts the exact UTF-8 byte limit and rejects an oversized stored page", () => {
		const boundary = { ...page, content: "x".repeat(MAX_ARCHIVE_BYTES) };
		saveArchivePage(project, boundary);
		expect(readArchivePage(project, page.id)).toMatchObject(boundary);
		writeFileSync(join(folder(), `${page.id}.md`), "x".repeat(MAX_ARCHIVE_BYTES + 1025));
		expect(() => readArchivePage(project, page.id)).toThrow(/read limit/);
	});

	it.each([".pi", ".pi/amnesia", ".pi/amnesia/archive"])("does not follow a symlink at %s", (relative) => {
		const outside = join(project, "outside");
		mkdirSync(outside);
		const parts = relative.split("/");
		if (parts.length > 1) mkdirSync(join(project, ...parts.slice(0, -1)), { recursive: true });
		symlinkSync(outside, join(project, relative), "dir");
		expect(() => saveArchivePage(project, page)).toThrow(/real directories/);
		expect(() => searchArchive(project, "probe")).toThrow(/real directories/);
		expect(readdirSync(outside)).toEqual([]);
	});

	it("refuses symlinked page reads and writes without touching its target", () => {
		saveArchivePage(project, page);
		const outside = join(project, "outside.md");
		writeFileSync(outside, "PRIVATE external content");
		symlinkSync(outside, join(folder(), "linked.md"));
		expect(() => readArchivePage(project, "linked")).toThrow(/regular files/);
		expect(() => saveArchivePage(project, { ...page, id: "linked" })).toThrow(/regular files/);
		// Search skips symlinked files without reading or leaking their target, while still returning healthy pages.
		expect(searchArchive(project, "PRIVATE").matches).toEqual([]);
		expect(searchArchive(project, "signed_probe").matches.map((match) => match.id)).toEqual([page.id]);
		expect(readFileSync(outside, "utf8")).toBe("PRIVATE external content");
	});

	it("checks the index boundary before saving any page", () => {
		saveArchivePage(project, page);
		rmSync(join(folder(), "INDEX.md"));
		const outside = join(project, "outside-index.md");
		writeFileSync(outside, "keep this");
		symlinkSync(outside, join(folder(), "INDEX.md"));
		expect(() => saveArchivePage(project, { ...page, id: "blocked" })).toThrow(/regular files/);
		expect(existsSync(join(folder(), "blocked.md"))).toBe(false);
		expect(readFileSync(outside, "utf8")).toBe("keep this");
	});
});

describe("project archive presence", () => {
	it("reports false when the archive directory is missing and never creates it", () => {
		expect(hasArchivePages(project)).toBe(false);
		expect(existsSync(join(project, ".pi"))).toBe(false);
		expect(hasArchivePages(join(project, "missing-workdir"))).toBe(false);
		expect(existsSync(join(project, ".pi"))).toBe(false);
	});

	it("reports false for an empty archive or one holding only INDEX.md", () => {
		mkdirSync(folder(), { recursive: true });
		expect(hasArchivePages(project)).toBe(false);
		writeFileSync(join(folder(), "INDEX.md"), "# Project archive\n");
		expect(hasArchivePages(project)).toBe(false);
	});

	it("ignores invalid filenames, subdirectories, and symlinks", () => {
		saveArchivePage(project, page);
		rmSync(join(folder(), `${page.id}.md`));
		writeFileSync(join(folder(), "UPPER.md"), "# Invalid id\n\nbody");
		writeFileSync(join(folder(), "notes.txt"), "not markdown");
		mkdirSync(join(folder(), "directory.md"));
		const outside = join(project, "outside.md");
		writeFileSync(outside, "# External\n\nbody");
		symlinkSync(outside, join(folder(), "linked.md"));
		expect(hasArchivePages(project)).toBe(false);
	});

	it("returns true on the first valid saved Markdown page", () => {
		saveArchivePage(project, page);
		expect(hasArchivePages(project)).toBe(true);
	});

	it("returns false without throwing on a symlinked archive directory", () => {
		const outside = join(project, "outside");
		mkdirSync(outside);
		writeFileSync(join(outside, "saved.md"), "# Saved\n\nbody");
		mkdirSync(join(project, ".pi/amnesia"), { recursive: true });
		symlinkSync(outside, join(project, ".pi/amnesia/archive"), "dir");
		expect(hasArchivePages(project)).toBe(false);
	});
});

describe("literal project archive search", () => {
	it("is case-insensitive, treats punctuation literally, and includes title matches", () => {
		saveArchivePage(project, { ...page, title: "CI.[LIVE]", content: "Exact command: RUN.[ABC] --fixture=π." });
		expect(searchArchive(project, "run.[abc]").matches).toHaveLength(1);
		expect(searchArchive(project, "RUNxA").matches).toHaveLength(0);
		expect(searchArchive(project, "ci.[live]").matches[0].excerpt).toBe("CI.[LIVE]");
	});

	it("limits output deterministically and keeps the query in a bounded excerpt", () => {
		for (let index = 11; index >= 0; index--) {
			saveArchivePage(project, {
				id: `page-${index.toString().padStart(2, "0")}`,
				title: "Saved page",
				content: `${"x".repeat(300)}NEEDLE${"y".repeat(300)}`,
			});
		}
		const result = searchArchive(project, "needle");
		expect(result.more).toBe(true);
		expect(result.matches).toHaveLength(10);
		expect(result.matches.map((match) => match.id)).toEqual(
			Array.from({ length: 10 }, (_, index) => `page-${index.toString().padStart(2, "0")}`),
		);
		for (const match of result.matches) {
			expect(match.excerpt).toContain("NEEDLE");
			expect(match.excerpt.length).toBeLessThanOrEqual(242);
		}
	});

	it.each(["", " ", "line\nbreak", "x".repeat(201)])("rejects query %j without creating an archive", (query) => {
		expect(() => searchArchive(project, query)).toThrow(/query must/);
		expect(existsSync(join(project, ".pi"))).toBe(false);
	});

	it("round-trips 48 generated Unicode pages and finds each unique literal", () => {
		let state = 0x4d595df4;
		for (let index = 0; index < 48; index++) {
			state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
			const literal = `PROBE.${index}[${state}]`;
			const content = `${"αβ".repeat(state % 20)}\n${literal} → café 日本語\n${"line\n".repeat(state % 7)}`;
			const generated = { id: `generated-${index}`, title: `Fixture ${index}`, content };
			saveArchivePage(project, generated);
			expect(readArchivePage(project, generated.id)).toMatchObject(generated);
			const result = searchArchive(project, literal.toLowerCase());
			expect(result.matches.map((match) => match.id)).toEqual([generated.id]);
			expect(result.matches[0].excerpt).toContain(literal);
		}
	});
});
