import { describe, expect, it } from "vitest";
import { findAiAttribution } from "../scripts/check-ai-attribution.mjs";

describe("findAiAttribution", () => {
	it("accepts a plain conventional commit", () => {
		expect(findAiAttribution("feat(ledger): add supersession entries\n\nWhy: stale reflections never leave.")).toEqual(
			[],
		);
	});

	it("accepts a human co-author", () => {
		expect(findAiAttribution("fix: x\n\nCo-authored-by: Jane Doe <jane@example.com>")).toEqual([]);
	});

	it.each([
		["Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"],
		["co-authored-by: GitHub Copilot <copilot@github.com>"],
		["Co-authored-by: Cursor Agent <cursoragent@cursor.com>"],
		["Signed-off-by: ChatGPT <chatgpt@openai.com>"],
		["Assisted-by: Gemini"],
		["Generated-by: Codex"],
		["🤖 Generated with [Claude Code](https://claude.com/claude-code)"],
		["Generated with Aider"],
		["Claude-Session: https://claude.ai/code/session_123"],
	])("rejects %s", (line) => {
		const findings = findAiAttribution(`chore: thing\n\n${line}`);
		expect(findings).toHaveLength(1);
		expect(findings[0].line).toBe(line);
	});

	it("does not flag the words in the subject or body prose", () => {
		expect(findAiAttribution("docs: explain how the Claude memory tool compares\n\nCompared with Copilot.")).toEqual(
			[],
		);
	});

	it("ignores git comment lines from the commit template", () => {
		expect(findAiAttribution("feat: x\n# Co-authored-by: Claude <noreply@anthropic.com>")).toEqual([]);
	});
});
