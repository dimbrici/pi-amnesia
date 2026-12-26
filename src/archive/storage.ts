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
import { compileLiteralQuery, formatMatchExcerpt } from "../text-search.js";

export const MAX_ARCHIVE_BYTES = 64 * 1024;
export const MAX_ARCHIVE_QUERY_LENGTH = 200;
export const ARCHIVE_READ_CHARS = 8_000;
export const MAX_ARCHIVE_MATCHES = 10;
export const MAX_ARCHIVE_LIST = 50;
const INDEX_FILE = "INDEX.md";
const RESERVED_INDEX_ID = "index";
const ID_PATTERN = /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/;

export type ArchivePage = { id: string; title: string; content: string; savedAt?: string };
export type ArchivePageSummary = { id: string; title: string; savedAt?: string };
export type ArchiveMatch = { id: string; title: string; excerpt: string; savedAt?: string };
export type ArchiveSaveResult = { page: ArchivePage; indexUpdated: boolean };

function errorCode(error: unknown): string | undefined {
	return error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
}

function missing(error: unknown): boolean {
	return errorCode(error) === "ENOENT";
}

export function validateArchiveId(id: string): void {
	if (typeof id !== "string" || id.length > 80 || !ID_PATTERN.test(id)) {
		throw new Error(
			"id must be a lowercase name of at most 80 characters, with single dots, hyphens or underscores between words",
		);
	}
	if (id.toLowerCase() === RESERVED_INDEX_ID) {
		throw new Error(`id "${RESERVED_INDEX_ID}" is reserved for ${INDEX_FILE}`);
	}
}

function assertRealDirectory(path: string): void {
	const stat = lstatSync(path);
	if (stat.isSymbolicLink() || !stat.isDirectory()) {
		throw new Error("archive directories must be real directories, not symbolic links");
	}
}

function ensureDirectoryStep(directory: string, create: boolean): boolean {
	try {
		assertRealDirectory(directory);
		return true;
	} catch (error) {
		if (!missing(error)) throw error;
		if (!create) return false;
		try {
			mkdirSync(directory);
		} catch (mkdirError) {
			if (errorCode(mkdirError) !== "EEXIST") throw mkdirError;
		}
		assertRealDirectory(directory);
		return true;
	}
}

function archiveDirectory(cwd: string, create: boolean): string | undefined {
	let directory = realpathSync(cwd);
	for (const part of [".pi", "amnesia", "archive"]) {
		directory = join(directory, part);
		if (!ensureDirectoryStep(directory, create)) return undefined;
	}
	return directory;
}

function checkFile(path: string): void {
	try {
		const stat = lstatSync(path);
		if (stat.isSymbolicLink() || !stat.isFile()) {
			throw new Error("archive pages and index must be regular files, not symbolic links");
		}
	} catch (error) {
		if (!missing(error)) throw error;
	}
}

function readTextWithMtime(path: string): { text: string; savedAt: string } {
	const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
	try {
		const stat = fstatSync(fd);
		if (!stat.isFile() || stat.size > MAX_ARCHIVE_BYTES + 1024) throw new Error("archive page exceeds the read limit");
		return { text: readFileSync(fd, "utf8"), savedAt: stat.mtime.toISOString() };
	} finally {
		closeSync(fd);
	}
}

function parsePage(id: string, text: string, savedAt?: string): ArchivePage {
	const heading = /^# ([^\r\n]+)\r?\n\r?\n/.exec(text);
	return {
		id,
		title: heading?.[1] ?? id,
		content: heading ? text.slice(heading[0].length) : text,
		...(savedAt ? { savedAt } : {}),
	};
}

function validPageEntryId(name: string): string | undefined {
	if (name.toLowerCase() === INDEX_FILE.toLowerCase() || !name.endsWith(".md")) return undefined;
	const id = name.slice(0, -3);
	if (!ID_PATTERN.test(id) || id.length > 80 || id.toLowerCase() === RESERVED_INDEX_ID) return undefined;
	return id;
}

function readPageStrict(directory: string, name: string, id: string): ArchivePage {
	const path = join(directory, name);
	checkFile(path);
	const { text, savedAt } = readTextWithMtime(path);
	return parsePage(id, text, savedAt);
}

function pagesInStrict(directory: string): ArchivePage[] {
	const pages: ArchivePage[] = [];
	for (const name of readdirSync(directory).sort()) {
		const id = validPageEntryId(name);
		if (!id) continue;
		pages.push(readPageStrict(directory, name, id));
	}
	return pages;
}

function* iterPagesSafe(directory: string): Generator<ArchivePage> {
	for (const name of readdirSync(directory).sort()) {
		const id = validPageEntryId(name);
		if (!id) continue;
		try {
			yield readPageStrict(directory, name, id);
		} catch {
			// Skip symlinks, oversized, or concurrently deleted files so one bad file cannot hide healthy pages.
		}
	}
}

function atomicWrite(directory: string, filename: string, text: string): void {
	const temporary = join(directory, `.tmp-${randomUUID()}`);
	try {
		writeFileSync(temporary, text, { flag: "wx" });
		renameSync(temporary, join(directory, filename));
	} catch (error) {
		rmSync(temporary, { force: true });
		throw error;
	}
}

function escapeTableCell(value: string): string {
	return value.replaceAll("\\", "\\\\").replaceAll("|", "\\|");
}

function indexText(pages: readonly ArchivePage[]): string {
	const rows = pages.map((page) => `| ${page.id} | ${escapeTableCell(page.title)} |`);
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

function normalizeAndValidatePage(page: ArchivePage): ArchivePage {
	validateArchiveId(page.id);
	const title = typeof page.title === "string" ? page.title.trim() : "";
	if (!title || title.length > 160 || /[\r\n\u2028\u2029]/u.test(title)) {
		throw new Error("title must be a non-empty single line of at most 160 characters");
	}
	if (
		typeof page.content !== "string" ||
		!page.content.trim() ||
		Buffer.byteLength(page.content, "utf8") > MAX_ARCHIVE_BYTES
	) {
		throw new Error(`content must be non-empty and at most ${MAX_ARCHIVE_BYTES} UTF-8 bytes`);
	}
	return { id: page.id, title, content: page.content };
}

export function saveArchivePage(cwd: string, page: ArchivePage): ArchiveSaveResult {
	const normalized = normalizeAndValidatePage(page);
	const directory = archiveDirectory(cwd, true);
	if (!directory) throw new Error("could not create archive directory");
	checkFile(join(directory, `${normalized.id}.md`));
	checkFile(join(directory, INDEX_FILE));
	atomicWrite(directory, `${normalized.id}.md`, `# ${normalized.title}\n\n${normalized.content}`);
	try {
		atomicWrite(directory, INDEX_FILE, indexText(pagesInStrict(directory)));
		return { page: normalized, indexUpdated: true };
	} catch {
		// The page is the durable write. A damaged or missing index never hides it from search.
		return { page: normalized, indexUpdated: false };
	}
}

export function readArchivePage(cwd: string, id: string): ArchivePage | undefined {
	validateArchiveId(id);
	const directory = archiveDirectory(cwd, false);
	if (!directory) return undefined;
	const path = join(directory, `${id}.md`);
	checkFile(path);
	try {
		const { text, savedAt } = readTextWithMtime(path);
		return parsePage(id, text, savedAt);
	} catch (error) {
		if (missing(error)) return undefined;
		throw error;
	}
}

function queryPattern(query: string): RegExp {
	const compiled = compileLiteralQuery(query, MAX_ARCHIVE_QUERY_LENGTH);
	if (!compiled.ok) throw new Error(compiled.error);
	return compiled.pattern;
}

export function listArchivePages(cwd: string): { pages: ArchivePageSummary[]; more: boolean } {
	const directory = archiveDirectory(cwd, false);
	const pages: ArchivePageSummary[] = [];
	if (!directory) return { pages, more: false };
	for (const page of iterPagesSafe(directory)) {
		if (pages.length === MAX_ARCHIVE_LIST) return { pages, more: true };
		pages.push({ id: page.id, title: page.title, ...(page.savedAt ? { savedAt: page.savedAt } : {}) });
	}
	return { pages, more: false };
}

/**
 * Report whether the project archive holds at least one valid saved page.
 * Reads only directory entries and file metadata so the check stays O(1) in
 * page size and never creates the archive directory.
 */
export function hasArchivePages(cwd: string): boolean {
	try {
		const directory = archiveDirectory(cwd, false);
		if (!directory) return false;
		for (const name of readdirSync(directory)) {
			if (!validPageEntryId(name)) continue;
			const path = join(directory, name);
			try {
				const stats = lstatSync(path);
				if (stats.isSymbolicLink() || !stats.isFile()) continue;
			} catch {
				// A file removed or unreadable after readdir is not a visible page.
				continue;
			}
			return true;
		}
	} catch {
		// Missing, symlinked, or inaccessible archive paths mean no visible pages.
		return false;
	}
	return false;
}

export function searchArchive(cwd: string, query: string): { matches: ArchiveMatch[]; more: boolean } {
	const pattern = queryPattern(query);
	const directory = archiveDirectory(cwd, false);
	const matches: ArchiveMatch[] = [];
	if (!directory) return { matches, more: false };
	for (const page of iterPagesSafe(directory)) {
		const text = `${page.title}\n${page.content}`;
		const match = pattern.exec(text);
		if (!match) continue;
		if (matches.length === MAX_ARCHIVE_MATCHES) return { matches, more: true };
		matches.push({
			id: page.id,
			title: page.title,
			excerpt: formatMatchExcerpt(text, match.index),
			...(page.savedAt ? { savedAt: page.savedAt } : {}),
		});
	}
	return { matches, more: false };
}
