import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	ARCHIVE_READ_CHARS,
	listArchivePages,
	MAX_ARCHIVE_BYTES,
	MAX_ARCHIVE_QUERY_LENGTH,
	readArchivePage,
	saveArchivePage,
	searchArchive,
} from "../archive/storage.js";

function errorResult(tool: string, error: unknown) {
	const reason = error instanceof Error ? error.message : "archive operation failed";
	return {
		content: [{ type: "text" as const, text: `${tool}: ${reason}` }],
		details: { status: "error" as const },
		isError: true,
	};
}

function formatSavedTag(savedAt?: string): string {
	return savedAt ? ` (saved ${savedAt.slice(0, 10)})` : "";
}

function readPageResult(cwd: string, id: string, rawOffset: number | undefined) {
	const offset = rawOffset ?? 0;
	if (!Number.isInteger(offset) || offset < 0) throw new Error("offset must be a non-negative integer");
	const page = readArchivePage(cwd, id);
	if (!page) {
		return {
			content: [{ type: "text" as const, text: `archive_search: no page ${id} in this project` }],
			details: { status: "not_found" as const },
		};
	}
	if (offset > 0 && offset >= page.content.length) throw new Error("offset is past the end of the page");
	const end = offset + ARCHIVE_READ_CHARS;
	const nextOffset = end < page.content.length ? end : undefined;
	const trailer = nextOffset === undefined ? "" : `\n[More text: archive_search id=${page.id} offset=${nextOffset}]`;
	return {
		content: [
			{
				type: "text" as const,
				text: `Archive [${page.id}] ${page.title}${formatSavedTag(page.savedAt)}\n\n${page.content.slice(offset, end)}${trailer}`,
			},
		],
		details: {
			status: "found" as const,
			id: page.id,
			offset,
			nextOffset,
			...(page.savedAt ? { savedAt: page.savedAt } : {}),
		},
	};
}

function listPagesResult(cwd: string) {
	const result = listArchivePages(cwd);
	const rows = result.pages.map((page) => `[${page.id}] ${page.title}${formatSavedTag(page.savedAt)}`);
	if (result.more) rows.push("More pages exist. Use query to narrow down.");
	return {
		content: [
			{
				type: "text" as const,
				text: rows.length
					? ["Project archive pages (id order). Read an id for its full content.", ...rows].join("\n")
					: "archive_search: no saved pages in this project",
			},
		],
		details: { status: "listed" as const, pages: result.pages, more: result.more },
	};
}

function searchPagesResult(cwd: string, query: string) {
	const result = searchArchive(cwd, query);
	const rows = result.matches.map(
		(match) => `[${match.id}] ${match.title}${formatSavedTag(match.savedAt)}\n${match.excerpt}`,
	);
	if (result.more) rows.push("More pages matched. Narrow the query.");
	return {
		content: [
			{
				type: "text" as const,
				text: rows.length
					? ["Project archive matches (id order). Read an id for its full content.", ...rows].join("\n\n")
					: "archive_search: no matching pages in this project",
			},
		],
		details: { status: "searched" as const, matches: result.matches, more: result.more },
	};
}

export function createArchiveSaveTool() {
	return defineTool({
		name: "archive_save",
		label: "Save project archive",
		description:
			"Save durable knowledge for later sessions in this project's .pi/amnesia/archive Markdown folder. " +
			"Choose a stable lowercase id (not 'index'). Saving the same id replaces that page in full; read it first when preserving earlier material. " +
			"Writes are your choice, not a background worker's. Other projects and current-session recall are separate.",
		promptSnippet: "Save durable project knowledge for later sessions with archive_save.",
		parameters: Type.Object({
			id: Type.String({
				minLength: 1,
				maxLength: 80,
				description: "Stable lowercase page name, such as deployment-notes.",
			}),
			title: Type.String({ minLength: 1, maxLength: 160, description: "Short single-line page title." }),
			content: Type.String({
				minLength: 1,
				description: `Complete Markdown body, at most ${MAX_ARCHIVE_BYTES} UTF-8 bytes.`,
			}),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			try {
				const saved = saveArchivePage(ctx.cwd, params);
				const warning = saved.indexUpdated
					? ""
					: " The page is saved, but its index could not be rebuilt; read it by id and rebuild the index on a later save.";
				return {
					content: [{ type: "text" as const, text: `Saved archive [${saved.page.id}] ${saved.page.title}.${warning}` }],
					details: { status: "saved" as const, id: saved.page.id, indexUpdated: saved.indexUpdated },
				};
			} catch (error) {
				return errorResult("archive_save", error);
			}
		},
	});
}

function executeArchiveSearch(cwd: string, params: { query?: string; id?: string; list?: boolean; offset?: number }) {
	const modes = [params.query !== undefined, params.id !== undefined, params.list === true].filter(Boolean).length;
	if (modes !== 1) throw new Error("pass exactly one of query, id, or list=true");
	if (params.id !== undefined) return readPageResult(cwd, params.id, params.offset);
	if (params.offset !== undefined) throw new Error("offset requires id");
	if (params.list === true) return listPagesResult(cwd);
	return searchPagesResult(cwd, params.query ?? "");
}

export function createArchiveSearchTool() {
	return defineTool({
		name: "archive_search",
		label: "Search project archive",
		description:
			"Search, list, or read this project's saved archive pages. " +
			"Pass query for a literal case-insensitive search (up to ten matching ids and excerpts in id order), " +
			"list=true to list saved page ids and titles, or id to read one page (with optional offset). " +
			"Search reads the Markdown pages directly, so an outdated index does not hide saved knowledge. " +
			"Pages are manual project files (not auto-updated by session supersessions); check each page's saved date before relying on it.",
		promptSnippet:
			"Find durable knowledge from earlier sessions with archive_search, then read the matching page by id.",
		parameters: Type.Object({
			query: Type.Optional(
				Type.String({
					minLength: 1,
					maxLength: MAX_ARCHIVE_QUERY_LENGTH,
					description: "Literal single-line phrase to find in saved titles and content.",
				}),
			),
			id: Type.Optional(
				Type.String({
					minLength: 1,
					maxLength: 80,
					description: "Read one saved page by its stable id instead of searching.",
				}),
			),
			list: Type.Optional(
				Type.Boolean({
					description: "List saved archive page ids and titles instead of searching or reading.",
				}),
			),
			offset: Type.Optional(
				Type.Integer({ minimum: 0, description: "Character offset returned by the previous page read; requires id." }),
			),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			try {
				return executeArchiveSearch(ctx.cwd, params);
			} catch (error) {
				return errorResult("archive_search", error);
			}
		},
	});
}

export function registerArchiveTools(pi: ExtensionAPI): void {
	pi.registerTool(createArchiveSaveTool());
	pi.registerTool(createArchiveSearchTool());
}
