import type { Entry } from "./types.js";

/** File lists in the shape Pi stores in a compaction entry's `details`. */
export type FileLists = {
	readFiles: string[];
	modifiedFiles: string[];
};

/** Structural twin of Pi's `FileOperations` (`preparation.fileOps`). */
export type FileOpSets = {
	read: Iterable<string>;
	written: Iterable<string>;
	edited: Iterable<string>;
};

function stringArray(value: unknown): string[] {
	return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

/** File lists recorded by the latest compaction entry on the branch (Pi's or ours), or empty. */
export function previousFileLists(entries: Entry[]): FileLists {
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry.type !== "compaction") continue;
		const details = entry.details as { readFiles?: unknown; modifiedFiles?: unknown } | null | undefined;
		return { readFiles: stringArray(details?.readFiles), modifiedFiles: stringArray(details?.modifiedFiles) };
	}
	return { readFiles: [], modifiedFiles: [] };
}

/**
 * Mirrors Pi's `computeFileLists` over `fileOps` plus the previous compaction's
 * lists (Pi itself ignores details written by a compaction hook, so without
 * this the cumulative lists would restart after every compaction we own).
 * Read-only files exclude anything modified; both lists are sorted.
 */
export function mergeFileLists(fileOps: FileOpSets | undefined, previous: FileLists): FileLists {
	const read = new Set<string>(previous.readFiles);
	const modified = new Set<string>(previous.modifiedFiles);
	if (fileOps) {
		for (const file of fileOps.read) read.add(file);
		for (const file of fileOps.written) modified.add(file);
		for (const file of fileOps.edited) modified.add(file);
	}
	return {
		readFiles: [...read].filter((file) => !modified.has(file)).sort(),
		modifiedFiles: [...modified].sort(),
	};
}

/** Pi's `formatFileOperations` format; empty string when there are no files. */
export function formatFileLists(readFiles: string[], modifiedFiles: string[]): string {
	const sections: string[] = [];
	if (readFiles.length > 0) sections.push(`<read-files>\n${readFiles.join("\n")}\n</read-files>`);
	if (modifiedFiles.length > 0) sections.push(`<modified-files>\n${modifiedFiles.join("\n")}\n</modified-files>`);
	return sections.join("\n\n");
}
