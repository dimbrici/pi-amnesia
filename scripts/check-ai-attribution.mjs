#!/usr/bin/env node
// Rejects commit messages that credit an AI tool: co-author and sign-off trailers,
// "Generated with ..." footers, and AI session links. Commits in this repository are
// authored by people; tools are not credited in history.
//
//   node scripts/check-ai-attribution.mjs --message-file <path>   (commit-msg hook)
//   node scripts/check-ai-attribution.mjs --range <base>..<head>  (CI, every commit in a PR)

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const AI_NAMES =
	/\b(claude|anthropic|copilot|openai|chatgpt|gpt-?\d|codex|gemini|jules|cursor ?agent|cursor|grok|xai|devin|aider|codeium|windsurf|tabnine|deepseek|amazon q|kiro|cline|roo ?code)\b/i;
const CREDIT_TRAILER = /^(co-authored-by|signed-off-by|assisted-by|generated-by|created-by)\s*:/i;
const GENERATED_FOOTER = /^\W*generated (with|by)\b/i;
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

function main(argv) {
	const [flag, value] = argv;
	const messages =
		flag === "--message-file" && value
			? [{ sha: "commit message", body: readFileSync(value, "utf8") }]
			: flag === "--range" && value
				? commitsInRange(value)
				: null;
	if (!messages) {
		console.error("usage: check-ai-attribution.mjs --message-file <path> | --range <base>..<head>");
		return 2;
	}
	let failed = false;
	for (const { sha, body } of messages) {
		for (const { line, reason } of findAiAttribution(body)) {
			console.error(`${sha}: ${reason}: ${line}`);
			failed = true;
		}
	}
	if (failed) console.error("Remove AI attribution lines from the commit message (see CONTRIBUTING.md).");
	return failed ? 1 : 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) process.exit(main(process.argv.slice(2)));
