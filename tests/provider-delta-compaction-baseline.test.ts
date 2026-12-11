import { describe, expect, it } from "vitest";

import { AMNESIA_OBSERVATIONS_RECORDED, type Entry, realTokensSinceAnchor } from "../src/session-ledger/index.js";
import { compactionEntry, observation, observationsRecordedEntry, rawMessage } from "./fixtures/session.js";

function assistant(id: string, totalTokens: number) {
	return rawMessage(id, "", {
		message: {
			role: "assistant",
			stopReason: "stop",
			content: [{ type: "text", text: "ok" }],
			usage: { input: totalTokens, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens },
		},
	});
}

describe("BUG: realContextTokensAtCoverage takes its baseline from before the latest compaction", () => {
	it("does not measure growth against a pre-compaction usage when coverage ends after the compaction", () => {
		// Pre-compaction request saw 20k tokens. Pi compacts; the memory summary plus retained tail
		// make the new context 30k (first post-compaction response a1). The observer then covers u1
		// (after the compaction, before a1). Current context: 50k.
		const entries = [
			rawMessage("u0", "x"),
			assistant("a0", 20_000),
			compactionEntry("cmp", { firstKeptEntryId: "u0" }),
			rawMessage("u1", "y"),
			observationsRecordedEntry("om", {
				observations: [observation("aaaaaaaaaaaa", { sourceEntryIds: ["u1"] })],
				coversUpToId: "u1",
			}),
			assistant("a1", 30_000),
		] as unknown as Entry[];

		const delta = realTokensSinceAnchor(entries, AMNESIA_OBSERVATIONS_RECORDED, 50_000);

		// Docstring of realContextTokensAfterCompaction: usage at/before a compaction is
		// PRE-compaction scale and must not be a baseline. The growth since coverage is at most
		// 50k - 30k = 20k (or unmeasurable); the code reports 50k - 20k = 30k.
		expect(delta === undefined || delta <= 20_000).toBe(true);
	});
});
