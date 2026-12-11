import { describe, expect, it } from "vitest";
import { estimateEntryTokens, estimateStringTokens, observationLineTokenCount } from "../src/tokens.js";

describe("estimateEntryTokens", () => {
	it("estimates message entries via pi's message estimator", () => {
		const tokens = estimateEntryTokens({
			type: "message",
			message: { role: "user", content: "hello world", timestamp: 0 },
		});
		expect(tokens).toBeGreaterThan(0);
	});

	it("estimates custom_message entries with string content", () => {
		expect(estimateEntryTokens({ type: "custom_message", content: "12345678" })).toBe(2);
	});

	it("estimates custom_message entries with block arrays and ignores non-text or malformed blocks", () => {
		expect(
			estimateEntryTokens({
				type: "custom_message",
				content: [
					null,
					{ type: "text", text: "1234" },
					{ type: "text", text: 42 },
					{ type: "image", data: "ignored" },
					{ type: "text", text: "" },
					{ type: "text", text: "12345678" },
				],
			}),
		).toBe(3);
	});

	it("returns 0 for missing message/content or non-string non-array custom content", () => {
		expect(estimateEntryTokens({ type: "message" })).toBe(0);
		expect(estimateEntryTokens({ type: "custom_message", content: { unexpected: true } })).toBe(0);
		expect(estimateEntryTokens({ type: "custom_message" })).toBe(0);
	});

	it("estimates branch_summary entries with string summary and returns 0 otherwise", () => {
		expect(estimateEntryTokens({ type: "branch_summary", summary: "123456789012" })).toBe(3);
		expect(estimateEntryTokens({ type: "branch_summary", summary: 42 })).toBe(0);
	});

	it("returns 0 for unknown entry types and counts full observation line metadata", () => {
		expect(estimateEntryTokens({ type: "model_change" })).toBe(0);
		expect(estimateStringTokens("12345")).toBe(2);
		// "[aaaaaaaaaaaa] 2026-05-02 10:00 [high] kept" = 43 chars -> ceil(43 / 4) = 11 tokens.
		expect(
			observationLineTokenCount({
				id: "aaaaaaaaaaaa",
				timestamp: "2026-05-02 10:00",
				relevance: "high",
				content: "kept",
			}),
		).toBe(11);
	});
});
