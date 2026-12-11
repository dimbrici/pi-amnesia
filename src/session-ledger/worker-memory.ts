import { observationToSummaryLine, reflectionToSummaryLine } from "./render-summary.js";
import type { Observation, Reflection } from "./types.js";

export type WorkerMemorySlice = {
	reflections: Reflection[];
	observations: Observation[];
	omittedReflections: number;
	omittedObservations: number;
};

function lineTokens(line: string): number {
	return Math.ceil(line.length / 4) + 1;
}

function pickOrder<T>(records: T[], from: "newest" | "oldest", priorityIndices?: readonly number[]): number[] {
	const base = from === "newest" ? records.map((_, i) => records.length - 1 - i) : records.map((_, i) => i);
	if (!priorityIndices || priorityIndices.length === 0) return base;
	const prioritySet = new Set(priorityIndices);
	const rest = base.filter((i) => !prioritySet.has(i));
	return [...priorityIndices, ...rest];
}

/**
 * Pick records whose rendered lines fit `budget`, starting from prioritized
 * records in exact priority order (when provided) and then the newest
 * (default) or oldest end, and return them in original order.
 */
function pick<T>(
	records: T[],
	line: (record: T) => string,
	budget: number,
	from: "newest" | "oldest",
	priorityIndices?: readonly number[],
): { kept: T[]; tokens: number } {
	const indexes: number[] = [];
	let tokens = 0;
	for (const i of pickOrder(records, from, priorityIndices)) {
		const cost = lineTokens(line(records[i]));
		// Skip a record that does not fit instead of stopping: a single long
		// newest record must not hide shorter older ones that still fit.
		if (tokens + cost > budget) continue;
		tokens += cost;
		indexes.push(i);
	}
	indexes.sort((a, b) => a - b);
	return { kept: indexes.map((i) => records[i]), tokens };
}

function reflectionPriorityIndices(
	reflections: readonly Reflection[],
	priorityIds?: readonly string[],
): number[] | undefined {
	if (!priorityIds || priorityIds.length === 0) return undefined;
	const indexById = new Map<string, number>();
	for (let i = 0; i < reflections.length; i++) indexById.set(reflections[i].id, i);
	const indices: number[] = [];
	const seen = new Set<number>();
	for (const id of priorityIds) {
		const index = indexById.get(id);
		if (index === undefined || seen.has(index)) continue;
		seen.add(index);
		indices.push(index);
	}
	return indices;
}

/**
 * Bound the prior memory a worker prompt carries. The ledger grows without
 * limit on long sessions; sending all of it with every observer, reflector,
 * or dropper call eventually exceeds the memory model's context window.
 * Observations get at least half the budget, reflections the rest (prioritized
 * subject matches in relevance order first, then newest first), and each side
 * reclaims what the other leaves unused.
 *
 * `observationsFrom: "oldest"` serves the dropper, whose job is pruning old
 * observations. A non-positive or non-finite budget returns everything.
 */
export function boundWorkerMemory(
	reflections: Reflection[],
	observations: Observation[],
	maxTokens: number,
	options: { observationsFrom?: "newest" | "oldest"; priorityReflectionIds?: readonly string[] } = {},
): WorkerMemorySlice {
	if (!Number.isFinite(maxTokens) || maxTokens <= 0) {
		return { reflections, observations, omittedReflections: 0, omittedObservations: 0 };
	}
	const from = options.observationsFrom ?? "newest";
	const priorityIndices = reflectionPriorityIndices(reflections, options.priorityReflectionIds);
	const reserved = pick(observations, observationToSummaryLine, Math.floor(maxTokens / 2), from);
	const keptReflections = pick(
		reflections,
		reflectionToSummaryLine,
		maxTokens - reserved.tokens,
		"newest",
		priorityIndices,
	);
	const keptObservations = pick(observations, observationToSummaryLine, maxTokens - keptReflections.tokens, from);
	return {
		reflections: keptReflections.kept,
		observations: keptObservations.kept,
		omittedReflections: reflections.length - keptReflections.kept.length,
		omittedObservations: observations.length - keptObservations.kept.length,
	};
}
