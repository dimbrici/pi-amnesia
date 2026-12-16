import { randomUUID } from "node:crypto";
import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";

export const MAX_ARCHIVE_BYTES = 64 * 1024;
export const MAX_ARCHIVE_QUERY_LENGTH = 200;
export const ARCHIVE_READ_CHARS = 8_000;
export const MAX_ARCHIVE_MATCHES = 10;
const INDEX_FILE = "INDEX.md";
const ID_PATTERN = /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/;

export type ArchivePage = { id: string; title: string; content: string };
export type ArchiveMatch = { id: string; title: string; excerpt: string };
export type ArchiveSaveResult = { page: ArchivePage; indexUpdated: boolean };

function missing(error: unknown): boolean {
	return error instanceof Error && (error as NodeJS.ErrnoException).code === "ENOENT";
}

export function validateArchiveId(id: string): void {
	if (typeof id !== "string" || id.length > 80 || !ID_PATTERN.test(id)) {
		throw new Error(
			"id must be a lowercase name of at most 80 characters, with single dots, hyphens or underscores between words",
		);
	}
}

function archiveDirectory(cwd: string, create: boolean): string | undefined {
	let directory = realpathSync(cwd);
	for (const part of [".pi", "amnesia", "archive"]) {
		directory = join(directory, part);
		try {
			const stat = lstatSync(directory);
			if (stat.isSymbolicLink() || !stat.isDirectory())
				throw new Error("archive directories must be real directories, not symbolic links");
		} catch (error) {
			if (!missing(error)) throw error;
			if (!create) return undefined;
			mkdirSync(directory, { mode: 0o700 });
		}
	}
	return directory;
}

function checkFile(path: string): void {
	try {
		const stat = lstatSync(path);
		if (stat.isSymbolicLink() || !stat.isFile())
			throw new Error("archive pages and index must be regular files, not symbolic links");
	} catch (error) {
		if (!missing(error)) throw error;
	}
}

function readText(path: string): string {
	const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
	try {
		const stat = fstatSync(fd);
		if (!stat.isFile() || stat.size > MAX_ARCHIVE_BYTES + 1024) throw new Error("archive page exceeds the read limit");
		return readFileSync(fd, "utf8");
	} finally {
		closeSync(fd);
	}
}

function parsePage(id: string, text: string): ArchivePage {
	const heading = /^# ([^\r\n]+)\n\n/.exec(text);
	return { id, title: heading?.[1] ?? id, content: heading ? text.slice(heading[0].length) : text };
}

function pagesIn(directory: string): ArchivePage[] {
	const pages: ArchivePage[] = [];
	for (const name of readdirSync(directory).sort()) {
		if (name === INDEX_FILE || !name.endsWith(".md")) continue;
		const id = name.slice(0, -3);
		if (!ID_PATTERN.test(id) || id.length > 80) continue;
		const path = join(directory, name);
		checkFile(path);
		pages.push(parsePage(id, readText(path)));
	}
	return pages;
}

function atomicWrite(directory: string, filename: string, text: string): void {
	const temporary = join(directory, `.tmp-${randomUUID()}`);
	try {
		writeFileSync(temporary, text, { flag: "wx", mode: 0o600 });
		renameSync(temporary, join(directory, filename));
	} finally {
		rmSync(temporary, { force: true });
	}
}

function indexText(pages: readonly ArchivePage[]): string {
	const rows = pages.map((page) => `| ${page.id} | ${page.title.replaceAll("|", "\\|")} |`);
	return [
		"# Project archive",
		"",
		"Rebuilt from the Markdown pages. Search reads the pages directly.",
		"",
		"| Id | Title |",
		"| --- | --- |",
		...rows,
		"",
	].join("\n");
}

function validatePage(page: ArchivePage): void {
	validateArchiveId(page.id);
	if (typeof page.title !== "string" || !page.title.trim() || page.title.length > 160 || /[\r\n]/.test(page.title)) {
		throw new Error("title must be a non-empty single line of at most 160 characters");
	}
	if (
		typeof page.content !== "string" ||
		!page.content.trim() ||
		Buffer.byteLength(page.content, "utf8") > MAX_ARCHIVE_BYTES
	) {
		throw new Error(`content must be non-empty and at most ${MAX_ARCHIVE_BYTES} UTF-8 bytes`);
	}
}

export function saveArchivePage(cwd: string, page: ArchivePage): ArchiveSaveResult {
	validatePage(page);
	const directory = archiveDirectory(cwd, true);
	if (!directory) throw new Error("could not create archive directory");
	checkFile(join(directory, `${page.id}.md`));
	checkFile(join(directory, INDEX_FILE));
	atomicWrite(directory, `${page.id}.md`, `# ${page.title}\n\n${page.content}`);
	try {
		atomicWrite(directory, INDEX_FILE, indexText(pagesIn(directory)));
		return { page, indexUpdated: true };
	} catch {
		// The page is the durable write. A damaged or missing index never hides it from search.
		return { page, indexUpdated: false };
	}
}

export function readArchivePage(cwd: string, id: string): ArchivePage | undefined {
	validateArchiveId(id);
	const directory = archiveDirectory(cwd, false);
	if (!directory) return undefined;
	const path = join(directory, `${id}.md`);
	checkFile(path);
	try {
		return parsePage(id, readText(path));
	} catch (error) {
		if (missing(error)) return undefined;
		throw error;
	}
}

function queryPattern(query: string): RegExp {
	const term = query.trim();
	if (!term || term.length > MAX_ARCHIVE_QUERY_LENGTH || /[\r\n\u2028\u2029]/u.test(term)) {
		throw new Error(`query must be a non-empty single line of at most ${MAX_ARCHIVE_QUERY_LENGTH} characters`);
	}
	return new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "iu");
}

function excerpt(text: string, index: number): string {
	const lineStart = text.lastIndexOf("\n", index) + 1;
	const nextLine = text.indexOf("\n", index);
	const lineEnd = nextLine === -1 ? text.length : nextLine;
	const from = Math.max(lineStart, index - 40);
	const to = Math.min(lineEnd, from + 240);
	return `${from > lineStart ? "…" : ""}${text.slice(from, to)}${to < lineEnd ? "…" : ""}`;
}

export function searchArchive(cwd: string, query: string): { matches: ArchiveMatch[]; more: boolean } {
	const pattern = queryPattern(query);
	const directory = archiveDirectory(cwd, false);
	const matches: ArchiveMatch[] = [];
	if (!directory) return { matches, more: false };
	for (const page of pagesIn(directory)) {
		const text = `${page.title}\n${page.content}`;
		const match = pattern.exec(text);
		if (!match) continue;
		if (matches.length === MAX_ARCHIVE_MATCHES) return { matches, more: true };
		matches.push({ id: page.id, title: page.title, excerpt: excerpt(text, match.index) });
	}
	return { matches, more: false };
}
