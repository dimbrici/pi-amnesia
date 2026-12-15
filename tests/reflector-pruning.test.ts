import { describe, expect, it } from "vitest";
import { selectDropCandidates } from "../src/agents/reflector/pruning.js";
import { observation, reflection } from "./fixtures/session.js";

describe("Reflector observation pruning", () => {
	it("prefers stronger reflection coverage before relevance when over cap", () => {
		const strongCritical = observation("aaaaaaaaaaaa", {
			relevance: "critical",
			timestamp: "2026-01-01T00:00:00.000Z",
		});
		const partialLow = observation("bbbbbbbbbbbb", { relevance: "low", timestamp: "2026-01-01T00:00:00.000Z" });
		const noneLow = observation("cccccccccccc", { relevance: "low", timestamp: "2026-01-01T00:00:00.000Z" });
		const observations = [strongCritical, partialLow, noneLow];
		const reflections = [
			reflection("rrrrrrrrrrr1", ["aaaaaaaaaaaa", "bbbbbbbbbbbb"]),
			reflection("rrrrrrrrrrr2", ["aaaaaaaaaaaa"]),
		];

		expect(
			selectDropCandidates(["cccccccccccc", "bbbbbbbbbbbb", "aaaaaaaaaaaa"], observations, 2, reflections),
		).toEqual(["aaaaaaaaaaaa", "bbbbbbbbbbbb"]);
	});

	it("keeps critical lower priority than lower relevance when coverage is equal", () => {
		const critical = observation("aaaaaaaaaaaa", { relevance: "critical", timestamp: "2026-01-01T00:00:00.000Z" });
		const high = observation("bbbbbbbbbbbb", { relevance: "high", timestamp: "2026-01-01T00:00:00.000Z" });
		const low = observation("cccccccccccc", { relevance: "low", timestamp: "2026-01-01T00:00:00.000Z" });
		const observations = [critical, high, low];
		const reflections = [
			reflection("rrrrrrrrrrr1", ["aaaaaaaaaaaa", "bbbbbbbbbbbb", "cccccccccccc"]),
			reflection("rrrrrrrrrrr2", ["aaaaaaaaaaaa", "bbbbbbbbbbbb", "cccccccccccc"]),
		];

		expect(
			selectDropCandidates(["aaaaaaaaaaaa", "bbbbbbbbbbbb", "cccccccccccc"], observations, 2, reflections),
		).toEqual(["cccccccccccc", "bbbbbbbbbbbb"]);
	});

	it("rejects uncovered and unknown observations and deduplicates proposals", () => {
		const covered = observation("aaaaaaaaaaaa");
		const uncovered = observation("bbbbbbbbbbbb");
		const reflections = [reflection("rrrrrrrrrrr1", [covered.id])];

		expect(
			selectDropCandidates([uncovered.id, covered.id, "missing", covered.id], [covered, uncovered], 4, reflections),
		).toEqual([covered.id]);
		expect(selectDropCandidates([covered.id], [covered], 0, reflections)).toEqual([]);
	});

	it("prefers older observations and breaks ties by proposal order", () => {
		const oldA = observation("aaaaaaaaaaaa", { timestamp: "2026-01-01T00:00:00.000Z" });
		const oldB = observation("bbbbbbbbbbbb", { timestamp: "2026-01-01T00:00:00.000Z" });
		const newC = observation("cccccccccccc", { timestamp: "2026-02-01T00:00:00.000Z" });
		const observations = [oldA, oldB, newC];
		const reflections = [
			reflection(
				"rrrrrrrrrrr1",
				observations.map(({ id }) => id),
			),
		];

		expect(selectDropCandidates([newC.id, oldB.id, oldA.id], observations, 2, reflections)).toEqual([oldB.id, oldA.id]);
	});
});
