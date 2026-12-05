// @ts-nocheck -- ported untyped from yet-another-harness PR #16 (context-guard); behaviour is pinned by tests/guard-*.test.ts. Typing it is a follow-up.
/**
 * Listing compressor: shortens old find/ls/glob output and grep output before it is
 * re-sent to the model. Contract: compress(text) returns a shorter summary of `text`,
 * or `text` itself when this compressor does not apply. Every compressed output ends
 * with a line stating how many input lines it summarises.
 * Pure: no I/O, no globals, deterministic (same input, same output).
 */

const MIN_LINES = 40;
const GREP_RE = /^(.+?):(\d+)[:\-](.*)$/;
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
  const body =
    grepLike * 10 >= lines.length * 6
      ? compressGrep(lines, matchFiles)
      : compressPaths(lines);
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

function compressPaths(lines) {
  // parent directory -> { files: base names, dirs: directory names with trailing "/" }
  const groups = new Map();
  const other = [];
  for (const line of lines) {
    if (!PATH_LINE_RE.test(line)) {
      other.push(line);
      continue;
    }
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

  let dirLines = [];
  for (const [parent, group] of groups) {
    if (group.files.length > 0) dirLines.push(fileLine(parent, group.files));
    if (group.dirs.length > 0) dirLines.push(dirsLine(parent, group.dirs));
  }
  if (dirLines.length > DIR_MAX) {
    const omitted = dirLines.length - DIR_HEAD - DIR_TAIL;
    dirLines = [
      ...dirLines.slice(0, DIR_HEAD),
      `… ${omitted} more directories …`,
      ...dirLines.slice(-DIR_TAIL),
    ];
  }

  const out = [...dirLines];
  if (other.length > OTHER_CAP) {
    out.push(...other.slice(0, OTHER_CAP), `… ${other.length - OTHER_CAP} more lines …`);
  } else {
    out.push(...other);
  }
  return out;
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

function compressGrep(lines, matchFiles) {
  const files = new Map();
  const notices = [];
  let total = 0;
  const entryFor = (file) => {
    let entry = files.get(file);
    if (!entry) {
      entry = { count: 0, context: 0, nums: [], hits: [] };
      files.set(file, entry);
    }
    return entry;
  };

  for (const line of lines) {
    const match = GREP_RE.exec(line);
    if (match) {
      total += 1;
      const [, file, num, content] = match;
      const entry = entryFor(file);
      entry.count += 1;
      if (entry.nums.length < LINE_NUMS_SHOWN) entry.nums.push(num);
      if (entry.hits.length < HITS_SHOWN) {
        entry.hits.push(`  L${num}: ${content.slice(0, CONTENT_MAX)}`);
      }
      continue;
    }
    const file = contextFile(line, matchFiles);
    if (file !== null) {
      entryFor(file).context += 1;
      continue;
    }
    // Group separators carry no information.
    if (line === "--") continue;
    notices.push(line);
  }

  let blocks = [...files].map(([file, entry]) => [grepHeader(file, entry), ...entry.hits]);
  if (blocks.length > FILE_MAX) {
    const omitted = blocks.length - FILE_HEAD - FILE_TAIL;
    blocks = [
      ...blocks.slice(0, FILE_HEAD),
      [`… ${omitted} more files …`],
      ...blocks.slice(-FILE_TAIL),
    ];
  }

  const out = blocks.flat();
  out.push(`${total} matches in ${files.size} files`);
  if (notices.length > NOTICES_SHOWN) {
    out.push(...notices.slice(0, NOTICES_SHOWN), `… ${notices.length - NOTICES_SHOWN} more lines …`);
  } else {
    out.push(...notices);
  }
  return out;
}

function grepHeader(file, entry) {
  const nums = entry.nums.map((num) => `L${num}`).join(", ");
  const more = entry.count > LINE_NUMS_SHOWN ? ", …" : "";
  const context = entry.context > 0 ? `, ${entry.context} context lines` : "";
  return `${file}: ${entry.count} matches (${nums}${more})${context}`;
}
