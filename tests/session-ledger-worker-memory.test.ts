import { describe, expect, it } from "vitest";

import { boundWorkerMemory } from "../src/session-ledger/index.js";
import { observation, reflection } from "./fixtures/session.js";

const reflections = [1, 2, 3, 4].map((i) =>
	reflection(`e${i}`.padEnd(12, "e"), ["aaaaaaaaaaaa"], { content: `Reflection ${i} ${"r".repeat(120)}` }),
);
const observations = [1, 2, 3, 4].map((i) =>
	observation(`a${i}`.padEnd(12, "a"), { content: `Observation ${i} ${"o".repeat(120)}` }),
);

describe("bounded worker memory", () => {
	it("returns everything without a positive budget", () => {
		const slice = boundWorkerMemory(reflections, observations, 0);

		expect(slice.reflections).toHaveLength(4);
		expect(slice.observations).toHaveLength(4);
		expect(slice.omittedReflections + slice.omittedObservations).toBe(0);
	});

	it("keeps the newest records within the budget, observations guaranteed half", () => {
		// Observation lines ~47 tokens, reflection lines ~39: a 200-token budget holds 2 of each.
		const slice = boundWorkerMemory(reflections, observations, 200);

		expect(slice.observations.map((obs) => obs.id)).toEqual(["a3aaaaaaaaaa", "a4aaaaaaaaaa"]);
		expect(slice.reflections.map((ref) => ref.id)).toEqual(["e3eeeeeeeeee", "e4eeeeeeeeee"]);
		expect(slice.omittedObservations).toBe(2);
		expect(slice.omittedReflections).toBe(2);
	});

	it("reserves bounded space for old pruning candidates and their supporting reflections", () => {
		const oldest = observation(observations[0].id);
		const supporting = { ...reflections[0], supportingObservationIds: [oldest.id] };
		const slice = boundWorkerMemory([supporting, ...reflections.slice(1)], [oldest, ...observations.slice(1)], 200, {
			pruningCandidateIds: new Set([oldest.id]),
		});

		expect(slice.observations).toContain(oldest);
		expect(slice.observations).toContain(observations[3]);
		expect(slice.reflections).toContain(supporting);
		expect(slice.omittedObservations).toBeGreaterThan(0);
	});

	it("lets reflections reclaim budget observations do not use", () => {
		const slice = boundWorkerMemory(reflections, observations.slice(0, 1), 200);

		// 2 reflections would fit alone in the half not reserved; with one small
		// observation all 4 reflections fit.
		expect(slice.observations).toHaveLength(1);
		expect(slice.reflections).toHaveLength(4);
	});

	it("prioritizes matching older reflections in relevance order before newest-first fill while keeping chronological order", () => {
		const slice = boundWorkerMemory(reflections, observations, 200, {
			priorityReflectionIds: ["e1eeeeeeeeee"],
		});

		expect(slice.reflections.map((ref) => ref.id)).toEqual(["e1eeeeeeeeee", "e4eeeeeeeeee"]);
		expect(slice.omittedReflections).toBe(2);

		// Tighter budget (1 reflection slot: ~47 obs + ~39 ref <= 110) keeps higher-ranked e1 over newer e2.
		const tight = boundWorkerMemory(reflections, observations, 110, {
			priorityReflectionIds: ["e1eeeeeeeeee", "e2eeeeeeeeee"],
		});
		expect(tight.reflections.map((ref) => ref.id)).toEqual(["e1eeeeeeeeee"]);
	});
});
