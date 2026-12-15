import { describe, expect, it } from "vitest";

import { maxDropCountForPool, observationPoolFullness, observationPoolMetrics } from "../src/agents/reflector/pool.js";
import { foldLedger } from "../src/session-ledger/index.js";
import { observationLineTokenCount } from "../src/tokens.js";
import {
	observation,
	observationsDroppedEntry,
	observationsRecordedEntry,
	textCustomMessage,
} from "./fixtures/session.js";

describe("Active observation pool metrics", () => {
	it("computes observation pool fullness defensively", () => {
		expect(observationPoolFullness(0, 100)).toBe(0);
		expect(observationPoolFullness(-1, 100)).toBe(0);
		expect(observationPoolFullness(10, 0)).toBe(0);
		expect(observationPoolFullness(10, Number.NaN)).toBe(0);
		expect(observationPoolFullness(25, 100)).toBe(0.25);
	});

	it("computes max drops from token excess above target", () => {
		const observations = Array.from({ length: 10 }, (_, index) =>
			observation(`${index}`.padStart(12, "a"), { relevance: "low", tokenCount: 10 }),
		);

		expect(maxDropCountForPool(observations, 100, 100)).toBe(0);
		expect(maxDropCountForPool(observations, 100, 90)).toBe(1);
		expect(maxDropCountForPool(observations, 100, 50)).toBe(5);
		expect(maxDropCountForPool(observations, 100, 0)).toBe(10);
	});

	it("uses active observation count for target-return max drops while critical ids remain eligible later", () => {
		const observations = [
			observation("aaaaaaaaaaaa", { relevance: "low", tokenCount: 10 }),
			observation("bbbbbbbbbbbb", { relevance: "medium", tokenCount: 10 }),
			observation("cccccccccccc", { relevance: "critical", tokenCount: 10 }),
			observation("dddddddddddd", { relevance: "critical", tokenCount: 10 }),
		];

		expect(maxDropCountForPool(observations, 40, 20)).toBe(2);
	});

	it("reports below-target pools as not ready", () => {
		const item = observation("aaaaaaaaaaaa", { relevance: "low" });
		const observations = [item];

		// Pool metrics count the full rendered line (id + timestamp + relevance + content).
		expect(observationLineTokenCount(item)).toBe(18);
		expect(observationPoolMetrics(observations, 100)).toMatchObject({
			observationTokens: 18,
			targetTokens: 100,
			tokensOverTarget: 0,
			fullness: 0.18,
			activeObservationCount: 1,
			droppableCount: 1,
			overTarget: false,
			ready: false,
		});
	});

	it("reports at-target pools as not ready", () => {
		// Pad content so each rendered line is exactly 50 tokens (200 chars).
		const observations = [
			observation("aaaaaaaaaaaa", { relevance: "low", content: "x".repeat(154) }),
			observation("bbbbbbbbbbbb", { relevance: "medium", content: "x".repeat(151) }),
		];

		const metrics = observationPoolMetrics(observations, 100);

		expect(metrics.observationTokens).toBe(100);
		expect(metrics.fullness).toBe(1);
		expect(metrics.tokensOverTarget).toBe(0);
		expect(metrics.maxDropsAllowed).toBe(0);
		expect(metrics.overTarget).toBe(false);
		expect(metrics.ready).toBe(false);
	});

	it("reports above-target pools as ready with target-return max drops", () => {
		// Pad content so each rendered line is exactly 50 tokens (200 chars).
		const observations = [
			observation("aaaaaaaaaaaa", { relevance: "low", content: "x".repeat(154) }),
			observation("bbbbbbbbbbbb", { relevance: "medium", content: "x".repeat(151) }),
			observation("cccccccccccc", { relevance: "critical", content: "x".repeat(149) }),
		];

		const metrics = observationPoolMetrics(observations, 100);

		expect(metrics.observationTokens).toBe(150);
		expect(metrics.tokensOverTarget).toBe(50);
		expect(metrics.activeObservationCount).toBe(3);
		expect(metrics.droppableCount).toBe(3);
		expect(metrics.maxDropsAllowed).toBe(1);
		expect(metrics.overTarget).toBe(true);
		expect(metrics.ready).toBe(true);
	});

	it("clamps target-return max drops to active observation count", () => {
		const observations = [
			observation("aaaaaaaaaaaa", { relevance: "low", content: "x" }),
			observation("bbbbbbbbbbbb", { relevance: "critical", content: "x" }),
		];

		const metrics = observationPoolMetrics(observations, 0);

		expect(metrics.tokensOverTarget).toBe(25);
		expect(metrics.maxDropsAllowed).toBe(2);
		expect(metrics.ready).toBe(true);
	});

	it("uses folded active observations so tombstones reduce readiness", () => {
		const dropped = observation("aaaaaaaaaaaa", { relevance: "low" });
		const active = observation("bbbbbbbbbbbb", { relevance: "low" });
		const entries = [
			textCustomMessage("raw-1", "aaaaaaaa"),
			observationsRecordedEntry("om-obs", { observations: [dropped, active], coversUpToId: "raw-1" }),
			observationsDroppedEntry("om-drop", { observationIds: ["aaaaaaaaaaaa"], coversUpToId: "raw-1" }),
		];

		const folded = foldLedger(entries);
		const metrics = observationPoolMetrics(folded.activeObservations, 100);

		expect(folded.activeObservations.map((obs) => obs.id)).toEqual(["bbbbbbbbbbbb"]);
		expect(metrics.observationTokens).toBe(18);
		expect(metrics.overTarget).toBe(false);
		expect(metrics.ready).toBe(false);
	});
});
