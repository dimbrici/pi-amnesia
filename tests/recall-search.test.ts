import { SessionManager } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { formatRecallCallForTui, formatRecallRenderedResultForTui, recallTool } from "../src/tools/recall.js";

function appendUser(session: SessionManager, text: string): string {
	return session.appendMessage({ role: "user", content: [{ type: "text", text }], timestamp: 1 });
}

function recall(session: SessionManager, params: Parameters<typeof recallTool.execute>[1]) {
	return recallTool.execute("recall-test", params, undefined, undefined, { sessionManager: session } as never);
}

function resultText(result: Awaited<ReturnType<typeof recall>>) {
	return result.content.map((block) => (block.type === "text" ? block.text : "")).join("\n");
}

function seededInteger(seed: number) {
	let state = Math.imul(seed, 0x9e3779b9) >>> 0;
	return (upperBound: number) => {
		state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
		return Math.floor((state / 2 ** 32) * upperBound);
	};
}

describe("recall branch text search", () => {
	it("finds compacted original text and returns a usable id and line number", async () => {
		const session = SessionManager.inMemory("/tmp/pi-amnesia-recall-test");
		const old = appendUser(session, "Prior decision\nUse RUN.[ABC] for the check.");
		const sibling = appendUser(session, "Sibling branch RUN.[ABC] must stay out.");
		session.branch(old);
		const kept = appendUser(session, "Pick up the task again.");
		session.appendCompaction("A task was discussed earlier.", kept, 100);
		expect(JSON.stringify(session.buildSessionProjection().messages)).not.toContain("RUN.[ABC]");

		const result = await recall(session, { query: "run.[abc]" });
		const text = resultText(result);
		expect(text).toContain(`[${old}] L2: Use RUN.[ABC] for the check.`);
		expect(text).not.toContain(sibling);
		expect(formatRecallRenderedResultForTui(result, false)).toContain(text);
		const original = await recall(session, { id: old, lines: "2" });
		expect(resultText(original)).toBe("L2: Use RUN.[ABC] for the check.");
	});

	it("searches original output and skips edit markers, compaction summaries and prior recall results", async () => {
		const session = SessionManager.inMemory("/tmp/pi-amnesia-recall-test");
		const appendToolResult = (toolName: string, text: string) =>
			session.appendMessage({
				role: "toolResult",
				toolCallId: `${toolName}-call`,
				toolName,
				content: [{ type: "text", text }],
				isError: false,
				timestamp: 1,
			});
		const original = appendToolResult("bash", "Deploy status\nE-409 from upstream");
		session.appendContextEdit(original, { content: [{ type: "text", text: "E-409 edit marker" }] });
		session.appendMessage({ role: "system", content: "E-409 system guidance", timestamp: 1 });
		const kept = appendUser(session, "Keep searching.");
		session.appendCompaction("E-409 generated summary", kept, 128);
		appendToolResult("recall", "E-409 repeated search result");

		const text = resultText(await recall(session, { query: "e-409" }));

		expect(text).toContain(`[${original}] L2: E-409 from upstream`);
		expect(text.match(/E-409/g)).toHaveLength(1);
	});

	it("accepts a 200-character query and returns a bounded excerpt containing the full match", async () => {
		const session = SessionManager.inMemory("/tmp/pi-amnesia-recall-test");
		const term = "x".repeat(200);
		const id = appendUser(session, "p".repeat(300) + term + "s".repeat(300));

		const text = resultText(await recall(session, { query: term }));

		expect(text).toContain(`[${id}] L1: …`);
		expect(text).toContain(`${term}…`);
	});

	it.each([
		[{}, "pass either id or query"],
		[{ id: "00000001", query: "needle" }, "pass either id or query"],
		[{ query: "needle", lines: "1" }, "lines, grep and offset require an id"],
		[{ query: "needle", grep: "x" }, "lines, grep and offset require an id"],
		[{ query: "needle", offset: 0 }, "lines, grep and offset require an id"],
		[{ query: "   " }, "query must be a non-empty single line of at most 200 characters"],
		[{ query: "two\nlines" }, "query must be a non-empty single line of at most 200 characters"],
		[{ query: "x".repeat(201) }, "query must be a non-empty single line of at most 200 characters"],
		[{ query: "missing" }, "no matching text on the current branch"],
	])("validates or reports empty results for %j", async (params, error) => {
		const session = SessionManager.inMemory("/tmp/pi-amnesia-recall-test");
		appendUser(session, "Another decision.");
		expect(resultText(await recall(session, params))).toBe(`recall: ${error}`);
	});

	it("renders a query distinctly from an id", () => {
		expect(formatRecallCallForTui(undefined, "CI [retry]")).toBe('recall "CI [retry]"');
	});

	it.each(Array.from({ length: 32 }, (_, index) => index + 1))(
		"returns a bounded, ordered and reopenable subset of original matches for generated branch %i",
		async (seed) => {
			const random = seededInteger(seed);
			const session = SessionManager.inMemory("/tmp/pi-amnesia-recall-test");
			const term = ["rUn.[1]", "déploi", "FOO+BAR", "CI(-GATE)"][seed % 4];
			const root = appendUser(session, "Initial context");
			const sibling = appendUser(session, `Off-branch ${term}`);
			session.branch(root);
			const expected: { id: string; line: number; source: string }[] = [];

			const size = 5 + random(30);
			for (let index = 0; index < size; index++) {
				const leadingLines = random(5);
				const needle = random(4) !== 0;
				const variation = random(2) ? term.toUpperCase() : term.toLowerCase();
				const prefix = "p".repeat(random(320));
				const suffix = "s".repeat(random(320));
				const source = prefix + (needle ? variation : "no match") + suffix;
				const lines = Array.from({ length: leadingLines }, () => (random(3) ? "ordinary line" : ""));
				const id = appendUser(session, [...lines, source, needle ? variation : "last line"].join("\n"));
				if (needle) expected.unshift({ id, line: leadingLines + 1, source });
			}

			const text = resultText(await recall(session, { query: ` ${term.toLowerCase()} ` }));
			const hits = Array.from(text.matchAll(/^\[([a-f0-9]{8})\] L(\d+): (.*)$/gm));
			expect(hits.map(([, id, line]) => [id, Number(line)])).toEqual(
				expected.slice(0, 10).map(({ id, line }) => [id, line]),
			);
			expect(text).not.toContain(sibling);
			expect(text.includes("More entries matched")).toBe(expected.length > 10);
			for (const [index, [, id, line, excerpt]] of hits.entries()) {
				expect(excerpt.length).toBeLessThanOrEqual(242);
				expect(excerpt.toLowerCase()).toContain(term.toLowerCase());
				expect(resultText(await recall(session, { id, lines: line }))).toBe(`L${line}: ${expected[index].source}`);
			}
		},
	);
});
