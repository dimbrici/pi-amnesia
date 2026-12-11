import { describe, expect, it } from "vitest";

import { resolveCompactionCut } from "../src/hooks/compaction-hook.js";
import {
	AMNESIA_OBSERVATIONS_RECORDED,
	buildCompactionProjection,
	type Entry,
	latestCoverageIndex,
	rawTokensSinceObservationCoverage,
} from "../src/session-ledger/index.js";
import { observation, observationsRecordedEntry, rawMessage } from "./fixtures/session.js";

describe("BUG (F-B3): progress.ts accepts a coverage marker the fold rejects", () => {
	const good = observation("aaaaaaaaaaaa", { content: "first fact", sourceEntryIds: ["u1"] });
	// One malformed record (relevance outside the enum) makes the whole entry invalid for the fold.
	const bad = {
		...observation("bbbbbbbbbbbb", { content: "the only memory of u2", sourceEntryIds: ["u2"] }),
		relevance: "urgent",
	};
	const entries = [
		rawMessage("u1", "a ".repeat(400)),
		observationsRecordedEntry("om-1", { observations: [good], coversUpToId: "u1" }),
		rawMessage("u2", "b ".repeat(400)),
		observationsRecordedEntry("om-2", { observations: [bad as any], coversUpToId: "u2" }),
		rawMessage("u3", "c ".repeat(400)),
	] as unknown as Entry[];

	it("does not advance the observation frontier past a marker whose records the fold ignores", () => {
		// Expected: frontier stays at u1 (index 0), so u2 still counts as unobserved.
		expect(latestCoverageIndex(entries, AMNESIA_OBSERVATIONS_RECORDED)).toBe(0);
	});

	it("never lets compaction discard u2 without memory of it", () => {
		const resolution = resolveCompactionCut(entries, "u3", { maxRetainedTokens: 100_000 });
		const projection = buildCompactionProjection(
			entries,
			resolution.kind === "cut" ? resolution.cut.foldThroughEntryId : "u3",
			{ observationsPoolMaxTokens: 20_000 },
		);
		// Either the cut keeps u2 (gap detected) or the summary carries u2's observation.
		const keepsU2 = resolution.kind === "delegate" || resolution.cut.firstKeptEntryId === "u2";
		const remembersU2 = projection.observations.some((o) => o.id === "bbbbbbbbbbbb");
		expect({ keepsU2, remembersU2, observerBacklog: rawTokensSinceObservationCoverage(entries) > 200 }).not.toEqual({
			keepsU2: false,
			remembersU2: false,
			observerBacklog: false,
		});
	});
});
