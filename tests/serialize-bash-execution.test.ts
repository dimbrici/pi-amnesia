import { describe, expect, it } from "vitest";

import { serializeSourceAddressedBranchEntries } from "../src/serialize.js";
import { type Entry, isSourceEntry, rawTokensSinceObservationCoverage } from "../src/session-ledger/index.js";

describe("BUG: user bash entries (role bashExecution) reach the observer with no command and no output", () => {
	// What pi stores for `!git log -1` typed by the user (BashExecutionMessage in pi's core/messages.d.ts).
	const bash = {
		type: "message",
		id: "b1b2b3b4",
		timestamp: "2026-05-02T10:00:00.000Z",
		message: {
			role: "bashExecution",
			command: "git log -1 --format=%H",
			output: "9f2c1e7d deploy commit pinned by the user",
			exitCode: 0,
			cancelled: false,
			truncated: false,
			timestamp: 1_746_180_000_000,
		},
	} as unknown as Entry;

	it("counts as source the observer must cover", () => {
		expect(isSourceEntry(bash)).toBe(true);
		expect(rawTokensSinceObservationCoverage([bash])).toBeGreaterThan(0);
	});

	it("is serialized for the observer with its command and output", () => {
		const { text, sourceEntryIds } = serializeSourceAddressedBranchEntries([bash as any]);
		// The entry is claimed (its id is in the chunk, so coverage will pass it)...
		expect(sourceEntryIds).toEqual(["b1b2b3b4"]);
		// ...but the observer is shown "[Tool result for undefined @ …]: " with nothing after it.
		expect(text).toContain("git log -1");
		expect(text).toContain("9f2c1e7d");
	});
});
