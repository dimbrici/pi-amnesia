// @ts-nocheck -- pins the branches of the guard functions split for CRAP (ub-mode refactoring). Behaviour only.
import assert from "node:assert/strict";
import { describe, it } from "vitest";

import { compress as codeCompress } from "../src/guard/compress/code.js";
import { compress as jsonCompress } from "../src/guard/compress/json.js";
import { guard } from "../src/guard/guard.js";
import { retrieve, selectText } from "../src/guard/retrieve.js";
import { hashId, Store } from "../src/guard/store.js";
import { cutLines, cutOmSummary, guardMessages, PROTECTED_TAIL, REASONING_TRIMMED } from "../src/guard/trim.js";

const big = (n, ch = "x") => ch.repeat(n);
const tail = (count = PROTECTED_TAIL) =>
	Array.from({ length: count }, (_, i) => ({ role: "user", content: `tail ${i}` }));
const toolResult = (text, extra = {}) => ({
	role: "toolResult",
	toolCallId: "c1",
	toolName: "web",
	content: [{ type: "text", text }],
	...extra,
});

describe("json compressRecords branches", () => {
	it("applies no numeric bounds to fewer than 20 records, and types an array-valued field as array", () => {
		const arr = Array.from({ length: 12 }, (_, i) => ({
			id: i,
			latency: i === 6 ? 99999 : 10,
			tags: [i],
			note: big(40, "n"),
		}));
		const out = JSON.parse(jsonCompress(JSON.stringify(arr)));
		assert.equal(out.__compressed_array, true);
		assert.deepEqual(out.__schema, { id: ["number"], latency: ["number"], note: ["string"], tags: ["array"] });
		assert.deepEqual(
			out.__kept.map((k) => k.__index),
			[0, 1, 2, 10, 11],
		);
		assert.equal(out.__omitted, 7);
		assert.equal(out.__stats.numeric.latency.max, 99999);
		assert.deepEqual(out.__stats.top, { note: [["nnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnn", 12]] });
	});

	it("keeps a non-object item at an edge as a __value entry", () => {
		const arr = [7, ...Array.from({ length: 11 }, (_, i) => ({ id: i, kind: "a", note: big(60, "n") }))];
		const out = JSON.parse(jsonCompress(JSON.stringify(arr)));
		assert.deepEqual(out.__kept[0], { __index: 0, __value: 7 });
		assert.deepEqual(
			out.__kept.map((k) => k.__index),
			[0, 1, 2, 10, 11],
		);
	});

	it("keeps an error record that is also an edge exactly once and counts no extra odd item", () => {
		const arr = Array.from({ length: 25 }, (_, i) => ({ id: i, ok: i !== 24, latency: 10 }));
		const out = JSON.parse(jsonCompress(JSON.stringify(arr)));
		assert.deepEqual(
			out.__kept.map((k) => k.__index),
			[0, 1, 2, 23, 24],
		);
		assert.equal(out.__kept[4].ok, false);
		assert.equal(out.__omitted, 20);
	});

	it("orders top values by count, then by string, when counts tie", () => {
		const arr = Array.from({ length: 22 }, (_, i) => ({ id: i, color: ["x", "y", "z"][i % 3] }));
		const out = JSON.parse(jsonCompress(JSON.stringify(arr)));
		assert.deepEqual(out.__stats.top.color, [
			["x", 8],
			["y", 7],
			["z", 7],
		]);
		const fourWay = Array.from({ length: 24 }, (_, i) => ({ id: i, color: ["m", "b", "q", "a"][i % 4] }));
		const outFourWay = JSON.parse(jsonCompress(JSON.stringify(fourWay)));
		assert.deepEqual(outFourWay.__stats.top.color, [
			["a", 6],
			["b", 6],
			["m", 6],
			["q", 6],
		]);
	});
});

describe("code compress numbering", () => {
	it("keeps a line's own number when a read-prefixed file has one unprefixed line", () => {
		const lines = Array.from({ length: 100 }, (_, i) =>
			i === 49 ? "function nine() {}" : `${i + 1}\tfunction f${i + 1}() {}`,
		);
		const out = codeCompress(lines.join("\n"));
		assert.ok(out.includes("L50: function nine() {}"), out);
		assert.ok(out.includes("L1: function f1() {}"), out);
	});
});

describe("trim budgetCut branches", () => {
	it("leaves a user message without content alone, and one with no text block alone", () => {
		const noContent = { role: "user" };
		const noText = { role: "user", content: [null, { type: "text", text: 5 }, { type: "image", data: "AAA" }] };
		const out = guardMessages([noContent, toolResult(big(20_000)), noText, ...tail()], 1_000);
		assert.equal(out[0], noContent);
		assert.equal(out[2], noText);
	});

	it("cuts the largest text block of a user message and keeps the other blocks identical, whatever the block order", () => {
		const image = { type: "image", data: "AAA" };
		const small = { type: "text", text: big(1_600, "s") };
		const large = { type: "text", text: big(3_000, "l") };
		const orders = [
			[image, large, small],
			[image, small, large],
		];
		for (const content of orders) {
			const [out] = guardMessages([{ role: "user", content }, toolResult(big(20_000)), ...tail()], 1_000);
			assert.equal(out.content[0], image);
			const cut = out.content[content.indexOf(large)];
			const kept = out.content[content.indexOf(small)];
			assert.equal(kept, content[content.indexOf(small)]);
			assert.ok(cut.text.includes("lines, ") && cut.text.includes("recall id="));
		}
	});

	it("skips a text block whose text is not a string when choosing the block to cut", () => {
		const message = {
			role: "user",
			content: [
				{ type: "text", text: 42 },
				{ type: "text", text: big(3_000) },
			],
		};
		const [out] = guardMessages([message, toolResult(big(20_000)), ...tail()], 1_000);
		assert.equal(out.content[0].text, 42);
		assert.ok(out.content[1].text.includes("recall id="));
	});

	it("re-cuts instead of reusing a sticky form that no longer fits the target", () => {
		const store = new Store();
		const userText = Array.from({ length: 300 }, (_, i) => `line ${i}: ${"u".repeat(90)}`).join("\n");
		const build = () => [{ role: "user", content: userText }, ...tail()];
		const first = guardMessages(build(), 20_000, store);
		const second = guardMessages(build(), 6_000, store);
		assert.ok(first[0].content.includes("recall id="));
		assert.ok(second[0].content.includes("recall id="));
		assert.ok(second[0].content.length < first[0].content.length);
	});
});

describe("trim trimBlock and trimMessage branches", () => {
	it("leaves signed thinking untouched during trimming and trims unsigned thinking in place", () => {
		// Pass 4 trims the sibling text block to reach target without running Pass 5 (dropReasoning),
		// pinning that both `signature` and `thinkingSignature` protect a thinking block from trimming.
		const signedBySignature = { type: "thinking", thinking: big(3_000, "a"), signature: "sig" };
		const signedByThinkingSignature = { type: "thinking", thinking: big(3_000, "b"), thinkingSignature: "sig" };
		const siblingText = { type: "text", text: big(20_000, "t") };
		const [kept] = guardMessages(
			[{ role: "assistant", content: [signedBySignature, signedByThinkingSignature, siblingText] }, ...tail()],
			12_000,
		);
		assert.equal(kept.content[0], signedBySignature);
		assert.equal(kept.content[1], signedByThinkingSignature);
		assert.ok(kept.content[2].text.includes("chars hidden here by a client-side trim"));

		// When still over target, Pass 5 drops all thinking blocks and leaves the placeholder.
		const [dropped] = guardMessages(
			[{ role: "assistant", content: [signedBySignature, signedByThinkingSignature] }, ...tail()],
			1_000,
		);
		assert.deepEqual(dropped.content, [{ type: "text", text: REASONING_TRIMMED }]);

		// Unsigned thinking is trimmed in place by Pass 4.
		const unsigned = { type: "thinking", thinking: big(20_000, "c") };
		const [out] = guardMessages([{ role: "assistant", content: [unsigned] }, ...tail()], 6_000);
		assert.equal(out.content[0].type, "thinking");
		assert.ok(out.content[0].thinking.includes("chars hidden here by a client-side trim"));
		assert.ok(out.content[0].thinking.length < 5_000);
	});

	it("keeps an unsigned thinking block that is short enough for the cut to leave unchanged", () => {
		// Pass 4 trims the long text block and leaves the short thinking block as the same object.
		const thinking = { type: "thinking", thinking: big(2_000, "u") };
		const text = { type: "text", text: big(6_000, "t") };
		const [, out] = guardMessages(
			[toolResult(big(20_000)), { role: "assistant", content: [thinking, text] }, ...tail()],
			8_000,
		);
		assert.equal(out.content[0], thinking);
		assert.ok(out.content[1].text.includes("chars hidden here by a client-side trim"));
	});

	it("returns a bash output unchanged when trimming would not shorten it", () => {
		const bash = { role: "bashExecution", command: "ls", output: big(1_600, "o") };
		const out = guardMessages([bash, toolResult(big(20_000)), ...tail()], 10_000);
		assert.equal(out[0], bash);
	});

	it("trims a string tool-result content, and leaves a short string alone", () => {
		const longString = { role: "toolResult", toolCallId: "c1", toolName: "web", content: big(20_000, "s") };
		const shortString = { role: "toolResult", toolCallId: "c2", toolName: "web", content: big(100, "k") };
		const out = guardMessages([longString, shortString, ...tail()], 3_000);
		assert.equal(typeof out[0].content, "string");
		assert.ok(out[0].content.includes("chars hidden here by a client-side trim"));
		assert.equal(out[1], shortString);
	});

	it("leaves a tool result without content alone", () => {
		const bare = { role: "toolResult", toolCallId: "c3", toolName: "web" };
		const out = guardMessages([bare, toolResult(big(20_000)), ...tail()], 1_000);
		assert.equal(out[0], bare);
	});

	it("keeps string assistant content as a string when dropReasoning runs", () => {
		const assistant = { role: "assistant", content: big(2_000, "a") };
		const out = guardMessages([assistant, toolResult(big(20_000)), ...tail()], 500);
		assert.equal(typeof out[0].content, "string");
	});
});

describe("trim cutOmSummary branches", () => {
	it("keeps the optional note line after the header and cuts the oldest reflections", () => {
		const reflections = Array.from(
			{ length: 6 },
			(_, i) => `[${String(i).repeat(12)}] reflection ${i} ${big(200, "r")}`,
		);
		const text = [
			"## Reflections",
			"(note: older reflections were summarised)",
			...reflections,
			"## Observations",
			"obs",
		].join("\n");
		const out = cutOmSummary(text, 500, "abcdef0123");
		assert.ok(out.includes("(note: older reflections were summarised)"));
		assert.ok(out.includes("older reflections hidden; they may hold facts"));
		assert.ok(out.includes(`[555555555555] reflection 5`));
		assert.ok(!out.includes("reflection 0 "));
		assert.ok(out.endsWith("## Observations\nobs"));
	});

	it("hands a summary with fewer than two reflection lines to cutLines", () => {
		const text = ["## Reflections", `[aaaaaaaaaaaa] only one ${big(3_000, "z")}`, "## Observations", "obs"].join("\n");
		assert.equal(cutOmSummary(text, 500, "abcdef0123"), cutLines(text, 500, "abcdef0123"));
	});
});

describe("retrieve selectText and normalizeId branches", () => {
	it("reports a line range that starts past the end of the text", () => {
		assert.equal(selectText("a\nb\nc", { lines: "50" }), "recall: lines 50 are outside 1-3");
	});

	it("treats a missing id as the empty id", () => {
		assert.equal(
			retrieve({}, new Store(), () => []),
			"recall: id  not found (the session may have changed)",
		);
	});
});

describe("guard rewriteMessage and collapse branches", () => {
	it("passes non-text blocks of a tool result through and compresses only the text block", () => {
		const image = { type: "image", data: "AAA" };
		const messages = [
			{
				role: "toolResult",
				toolCallId: "c1",
				toolName: "web",
				content: [image, null, { type: "text", text: 5 }, { type: "text", text: big(8_000) }],
			},
			{ role: "assistant", content: [{ type: "text", text: "ok" }] },
			...tail(),
		];
		const { messages: out } = guard(messages, { target: 1_000, store: new Store() });
		assert.equal(out[0].content[0], image);
		assert.equal(out[0].content[1], null);
		assert.equal(out[0].content[2].text, 5);
		assert.equal(
			out[0].content[3].text,
			`[old web output: 1 lines, 8000 chars hidden · recall id=${hashId(big(8_000))}]`,
		);
	});

	it("collapses a tool result without a tool name under the bash label, and keeps its short text blocks", () => {
		const text = big(500, "q");
		const messages = [
			{
				role: "toolResult",
				toolCallId: "c1",
				content: [
					{ type: "text", text: "short" },
					{ type: "text", text },
				],
			},
			{ role: "assistant", content: [{ type: "text", text: "ok" }] },
			...tail(),
		];
		const { messages: out } = guard(messages, { target: 200, store: new Store() });
		assert.equal(out[0].content[0].text, "short");
		assert.equal(out[0].content[1].text, `[old bash output: 1 lines, 500 chars hidden · recall id=${hashId(text)}]`);
	});
});
