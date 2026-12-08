import { describe, expect, it } from "vitest";

import { renderSummaryWithBudget } from "../src/session-ledger/render-summary.js";
import { observation } from "./fixtures/session.js";

describe("BUG (cosmetic): the omission line calls the newest observation 'older'", () => {
	it("does not say 'older' when the omitted record is the newest one", () => {
		const oldShort = observation("aaaaaaaaaaaa", { content: "short old fact" });
		const newestLong = observation("bbbbbbbbbbbb", { content: "latest state ".repeat(300) });
		// Budget: fixed overhead (~300 tokens) plus room for the short line only.
		const out = renderSummaryWithBudget([], [oldShort, newestLong], { maxTokens: 420 });
		expect(out.observations.map((o) => o.id)).toEqual(["aaaaaaaaaaaa"]);
		expect(out.text).not.toContain("1 older observation omitted");
	});
});
