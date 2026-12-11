// @ts-nocheck -- ported untyped from yet-another-harness PR #16 (context-guard); behaviour is pinned by tests/guard-*.test.ts. Typing it is a follow-up.
/**
 * Listing compressor: shortens old find/ls/glob output and grep output before it is
 * re-sent to the model. Contract: compress(text) returns a shorter summary of `text`,
 * or `text` itself when this compressor does not apply. Every compressed output ends
 * with a line stating how many input lines it summarises.
 * Pure: no I/O, no globals, deterministic (same input, same output).
 */

const MIN_LINES = 40;
const GREP_RE = /^(.+?):(\d+)[:-](.*)$/;
const PATH_LINE_RE = /^\S+$/;

const DIR_MAX = 60;
const DIR_HEAD = 40;
const DIR_TAIL = 10;
const NAMES_SHOWN = 5;
const OTHER_CAP = 20;

const FILE_MAX = 60;
const FILE_HEAD = 40;
const FILE_TAIL = 10;
const LINE_NUMS_SHOWN = 10;
const HITS_SHOWN = 3;
const CONTENT_MAX = 200;
const NOTICES_SHOWN = 10;

export function compress(text) {
	const lines = text.split(/\r?\n/).filter((line) => line.trim() !== "");
	if (lines.length < MIN_LINES) return text;
	const matchFiles = new Set();
	for (const line of lines) {
		const match = GREP_RE.exec(line);
		if (match) matchFiles.add(match[1]);
	}
	// Grep-shaped lines: match lines plus -C context lines.
	let grepLike = 0;
	for (const line of lines) {
		if (GREP_RE.test(line) || contextFile(line, matchFiles) !== null) grepLike += 1;
	}
	// Integer form of grepLike / lines.length >= 0.6.
	const body = grepLike * 10 >= lines.length * 6 ? compressGrep(lines, matchFiles) : compressPaths(lines);
	body.push(`(${lines.length} lines summarised)`);
	return body.join("\n");
}

// A grep -C context line looks like `<file>-<num>-<content>`. The file part is only
// trusted when it is the file of some match line; file names may contain hyphens,
// so every `-<digits>-` split point is tried.
function contextFile(line, matchFiles) {
	for (const m of line.matchAll(/(?=-(\d+)-)/g)) {
		const file = line.slice(0, m.index);
		if (matchFiles.has(file)) return file;
	}
	return null;
}

/** Adds one path line to its parent directory's group: { files: base names, dirs: names with trailing "/" }. */
function addPath(groups, line) {
	const isDir = line.endsWith("/");
	const trimmed = isDir ? line.slice(0, -1) : line;
	const slash = trimmed.lastIndexOf("/");
	const parent = slash === -1 ? "." : trimmed.slice(0, slash);
	const name = trimmed.slice(slash + 1);
	let group = groups.get(parent);
	if (!group) {
		group = { files: [], dirs: [] };
		groups.set(parent, group);
	}
	if (isDir) group.dirs.push(`${name}/`);
	else group.files.push(name);
}

/** One summary line per parent directory for its files and, after them, for its subdirectories. */
function directoryLines(groups) {
	const dirLines = [];
	for (const [parent, group] of groups) {
		if (group.files.length > 0) dirLines.push(fileLine(parent, group.files));
		if (group.dirs.length > 0) dirLines.push(dirsLine(parent, group.dirs));
	}
	return dirLines;
}

/** Directory lines beyond DIR_MAX keep the first DIR_HEAD and the last DIR_TAIL. */
function capDirectories(dirLines) {
	if (dirLines.length <= DIR_MAX) return dirLines;
	const omitted = dirLines.length - DIR_HEAD - DIR_TAIL;
	return [...dirLines.slice(0, DIR_HEAD), `… ${omitted} more directories …`, ...dirLines.slice(-DIR_TAIL)];
}

/** Keeps at most `cap` lines verbatim, followed by a count of the rest. */
function capLines(lines, cap) {
	if (lines.length <= cap) return lines;
	return [...lines.slice(0, cap), `… ${lines.length - cap} more lines …`];
}

function compressPaths(lines) {
	const groups = new Map();
	const other = [];
	for (const line of lines) {
		if (PATH_LINE_RE.test(line)) addPath(groups, line);
		else other.push(line);
	}
	return [...capDirectories(directoryLines(groups)), ...capLines(other, OTHER_CAP)];
}

function nameList(names) {
	const shown = names.slice(0, NAMES_SHOWN).join(", ");
	const more = names.length > NAMES_SHOWN ? `, +${names.length - NAMES_SHOWN}` : "";
	return `${shown}${more}`;
}

function fileLine(parent, names) {
	return `${parent}/ (${names.length} files: ${nameList(names)})`;
}

function dirsLine(parent, names) {
	return `${parent}/ (dirs: ${nameList(names)})`;
}

/** The per-file record for `file`, created on first use. */
function entryFor(files, file) {
	let entry = files.get(file);
	if (!entry) {
		entry = { count: 0, context: 0, nums: [], hits: [] };
		files.set(file, entry);
	}
	return entry;
}

/** Records one match line: its count, the first line numbers and the first hits of its file. */
function recordMatch(files, match) {
	const [, file, num, content] = match;
	const entry = entryFor(files, file);
	entry.count += 1;
	if (entry.nums.length < LINE_NUMS_SHOWN) entry.nums.push(num);
	if (entry.hits.length < HITS_SHOWN) {
		entry.hits.push(`  L${num}: ${content.slice(0, CONTENT_MAX)}`);
	}
}

/**
 * Sorts the grep lines into per-file records: match lines, context lines of a known match file, and
 * notices (anything else that is not a group separator).
 */
function collectGrep(lines, matchFiles) {
	const files = new Map();
	const notices = [];
	let total = 0;
	for (const line of lines) {
		const match = GREP_RE.exec(line);
		if (match) {
			total += 1;
			recordMatch(files, match);
			continue;
		}
		const file = contextFile(line, matchFiles);
		if (file !== null) {
			entryFor(files, file).context += 1;
		} else if (line !== "--") {
			// Group separators ("--") carry no information; everything else is a notice.
			notices.push(line);
		}
	}
	return { files, notices, total };
}

/** File blocks beyond FILE_MAX keep the first FILE_HEAD and the last FILE_TAIL. */
function capFileBlocks(blocks) {
	if (blocks.length <= FILE_MAX) return blocks;
	const omitted = blocks.length - FILE_HEAD - FILE_TAIL;
	return [...blocks.slice(0, FILE_HEAD), [`… ${omitted} more files …`], ...blocks.slice(-FILE_TAIL)];
}

function compressGrep(lines, matchFiles) {
	const { files, notices, total } = collectGrep(lines, matchFiles);
	const blocks = capFileBlocks([...files].map(([file, entry]) => [grepHeader(file, entry), ...entry.hits]));
	return [...blocks.flat(), `${total} matches in ${files.size} files`, ...capLines(notices, NOTICES_SHOWN)];
}

function grepHeader(file, entry) {
	const nums = entry.nums.map((num) => `L${num}`).join(", ");
	const more = entry.count > LINE_NUMS_SHOWN ? ", …" : "";
	const context = entry.context > 0 ? `, ${entry.context} context lines` : "";
	return `${file}: ${entry.count} matches (${nums}${more})${context}`;
}
