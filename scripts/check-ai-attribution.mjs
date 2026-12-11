#!/usr/bin/env node
// Rejects commit messages that credit an AI tool: co-author and sign-off trailers,
// "Generated with ..." footers, and AI session links. Commits and pull requests in this
// repository are authored by people; tools are not credited in history.
//
//   node scripts/check-ai-attribution.mjs --message-file <path>   (commit-msg hook)
//   node scripts/check-ai-attribution.mjs --range <base>..<head>  (CI, every commit in a PR)
//   node scripts/check-ai-attribution.mjs --strip <path>          (prints the text without
//                                                                  attribution lines; PR bodies)

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const AI_NAMES =
	/\b(claude|anthropic|copilot|openai|chatgpt|gpt-?\d|codex|gemini|jules|cursor ?agent|cursor|grok|xai|devin|aider|codeium|windsurf|tabnine|deepseek|amazon q|kiro|cline|roo ?code)\b/i;
const CREDIT_TRAILER = /^(co-authored-by|signed-off-by|assisted-by|generated-by|created-by)\s*:/i;
const GENERATED_FOOTER = /^[\W_]*generated (with|by)\b/i;
const SESSION_TRAILER = /^[a-z-]*session\s*:\s*https?:\/\/\S*(claude|openai|chatgpt|cursor|copilot)/i;

/** @param {string} message @returns {{ line: string, reason: string }[]} */
export function findAiAttribution(message) {
	const findings = [];
	for (const raw of message.split(/\r?\n/)) {
		const line = raw.trim();
		if (line === "" || line.startsWith("#")) continue;
		if (CREDIT_TRAILER.test(line) && AI_NAMES.test(line)) findings.push({ line, reason: "AI credited in a trailer" });
		else if (GENERATED_FOOTER.test(line) && AI_NAMES.test(line))
			findings.push({ line, reason: "AI generation footer" });
		else if (SESSION_TRAILER.test(line)) findings.push({ line, reason: "AI session link" });
	}
	return findings;
}

/**
 * Removes the lines findAiAttribution flags, plus a `---` separator and blank lines that only
 * led up to them, so a footer appended under a rule leaves no trace. Other text is unchanged.
 * @param {string} text @returns {string}
 */
export function stripAiAttribution(text) {
	const lines = text.split(/\r?\n/);
	const kept = lines.filter((line) => findAiAttribution(line).length === 0);
	if (kept.length === lines.length) return text;
	while (kept.length > 0 && /^\s*(-{3,}|\*{3,}|_{3,})?\s*$/.test(kept[kept.length - 1])) kept.pop();
	return `${kept.join("\n")}\n`;
}

function commitsInRange(range) {
	const out = execFileSync("git", ["log", "--format=%H%x00%B%x01", range], { encoding: "utf8" });
	return out
		.split("\x01")
		.map((chunk) => chunk.trim())
		.filter(Boolean)
		.map((chunk) => {
			const [sha, body] = chunk.split("\x00");
			return { sha: sha.slice(0, 12), body: body ?? "" };
		});
}

function resolveMessages(flag, value, io) {
	if (flag === "--message-file" && value) {
		return [{ sha: "commit message", body: io.readFile(value) }];
	}
	if (flag === "--range" && value) {
		return io.commitsInRange(value);
	}
	return null;
}

function reportFindings(messages, logError) {
	let failed = false;
	for (const { sha, body } of messages) {
		for (const { line, reason } of findAiAttribution(body)) {
			logError(`${sha}: ${reason}: ${line}`);
			failed = true;
		}
	}
	if (failed) logError("Remove AI attribution lines from the commit message (see CONTRIBUTING.md).");
	return failed ? 1 : 0;
}

const DEFAULT_IO = {
	readFile: (path) => readFileSync(path, "utf8"),
	commitsInRange,
	writeStdout: (text) => process.stdout.write(text),
	logError: (line) => console.error(line),
};

export function main(argv, io = DEFAULT_IO) {
	const [flag, value] = argv;
	if (flag === "--strip" && value) {
		io.writeStdout(stripAiAttribution(io.readFile(value)));
		return 0;
	}
	const messages = resolveMessages(flag, value, io);
	if (!messages) {
		io.logError("usage: check-ai-attribution.mjs --message-file <path> | --range <base>..<head> | --strip <path>");
		return 2;
	}
	return reportFindings(messages, io.logError);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) process.exit(main(process.argv.slice(2)));
