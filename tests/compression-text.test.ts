import { describe, expect, it } from "vitest";
import { compressText, MIN_COMPRESS_CHARS, marker } from "../src/compression/text.js";
import { hashId, Store } from "../src/guard/store.js";

describe("compressText", () => {
	it("returns text below MIN_COMPRESS_CHARS untouched", () => {
		const store = new Store();
		const short = "a".repeat(MIN_COMPRESS_CHARS - 1);
		expect(compressText(short, "bash", store)).toBe(short);
		expect(store.original(hashId(short))).toBeUndefined();
	});

	it("compresses long plain text with head/tail framing and stores original for recall", () => {
		const store = new Store();
		const text = Array.from({ length: 120 }, (_, i) => `plain line ${i}: ${"x".repeat(40)}`).join("\n");
		const out = compressText(text, undefined, store);
		const id = hashId(text);
		expect(out.length).toBeLessThan(text.length * 0.8);
		expect(out).toContain(marker(id, "plain", 120));
		expect(store.original(id)).toBe(text);
		expect(store.isForm("out", out)).toBe(true);
	});

	it("returns cached compressed form when given the same input or already-compressed output", () => {
		const store = new Store();
		const text = Array.from({ length: 120 }, (_, i) => `repeat line ${i}: ${"y".repeat(40)}`).join("\n");
		const first = compressText(text, undefined, store);
		expect(compressText(text, undefined, store)).toBe(first);
		expect(compressText(first, undefined, store)).toBe(first);
	});

	it("routes structured JSON through the json compressor", () => {
		const store = new Store();
		const payload = JSON.stringify(
			{ items: Array.from({ length: 150 }, (_, i) => ({ id: i, label: `item-${i}` })) },
			null,
			2,
		);
		const out = compressText(payload, "bash", store);
		expect(out).toContain("[compressed json:");
		expect(store.original(hashId(payload))).toBe(payload);
	});
});
