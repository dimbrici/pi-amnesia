import { entryIndexById } from "./progress.js";
import {
	AMNESIA_FOLDED,
	type Entry,
	isMemoryDetails,
	isObservationsDroppedEntry,
	isObservationsRecordedEntry,
	isReflectionsRecordedEntry,
	isReflectionsSupersededEntry,
	type MemoryDetails,
	type Observation,
	type Reflection,
} from "./types.js";

export type Projection = {
	observations: Observation[];
	reflections: Reflection[];
};

export type ProjectionDiff = {
	observationsOnlyInFull: Observation[];
	reflectionsOnlyInFull: Reflection[];
	droppedOnlyInFull: Observation[];
};

export type CompactionProjectionConfig = {
	observationsPoolMaxTokens: number;
};

export type CompactionProjection = Projection & {
	fullFold: boolean;
	details: MemoryDetails;
};

type ProjectionBoundary = { kind: "entry"; entryId: string } | { kind: "tip" };

type ProjectionFoldOptions = {
	observationsBoundary: ProjectionBoundary;
	reflectionsBoundary: ProjectionBoundary;
	dropsBoundary: ProjectionBoundary;
};

function entryBoundary(entryId: string): ProjectionBoundary {
	return { kind: "entry", entryId };
}

function tipBoundary(): ProjectionBoundary {
	return { kind: "tip" };
}

function boundaryIndex(entries: Entry[], indexes: Map<string, number>, boundary: ProjectionBoundary): number {
	if (boundary.kind === "tip") return entries.length - 1;
	return indexes.get(boundary.entryId) ?? -1;
}

function coverageIndex(entry: Entry & { data: { coversUpToId: string } }, indexes: Map<string, number>): number {
	return indexes.get(entry.data.coversUpToId) ?? -1;
}

function isAtOrBefore(index: number, boundaryIndex: number): boolean {
	return index >= 0 && boundaryIndex >= 0 && index <= boundaryIndex;
}

function isCoveredAtOrBefore(
	entry: Entry & { data: { coversUpToId: string } },
	indexes: Map<string, number>,
	boundaryIndex: number,
): boolean {
	return isAtOrBefore(coverageIndex(entry, indexes), boundaryIndex);
}

function appendUniqueById<T extends { id: string }>(target: T[], seen: Set<string>, items: T[]): void {
	for (const item of items) {
		if (seen.has(item.id)) continue;
		seen.add(item.id);
		target.push(item);
	}
}

type ProjectionFoldState = {
	observations: Observation[];
	reflections: Reflection[];
	observationsById: Set<string>;
	reflectionsById: Set<string>;
	droppedObservationIds: Set<string>;
	supersededReflectionIds: Set<string>;
};

type ResolvedBoundaries = {
	observations: number;
	reflections: number;
	drops: number;
};

function appendReflectionsForProjection(state: ProjectionFoldState, reflections: Reflection[]): void {
	for (const reflection of reflections) {
		if (state.supersededReflectionIds.delete(reflection.id)) {
			const existingIndex = state.reflections.findIndex((item) => item.id === reflection.id);
			if (existingIndex >= 0) state.reflections[existingIndex] = reflection;
			else state.reflections.push(reflection);
			state.reflectionsById.add(reflection.id);
			continue;
		}
		if (state.reflectionsById.has(reflection.id)) continue;
		state.reflectionsById.add(reflection.id);
		state.reflections.push(reflection);
	}
}

function applyProjectionMaintenanceEntry(
	entry: Entry,
	state: ProjectionFoldState,
	boundaries: ResolvedBoundaries,
	indexes: Map<string, number>,
): void {
	if (isReflectionsSupersededEntry(entry) && isCoveredAtOrBefore(entry, indexes, boundaries.reflections)) {
		for (const supersession of entry.data.supersessions) {
			state.supersededReflectionIds.add(supersession.supersededId);
		}
		return;
	}
	if (isObservationsDroppedEntry(entry) && isCoveredAtOrBefore(entry, indexes, boundaries.drops)) {
		for (const observationId of entry.data.observationIds) state.droppedObservationIds.add(observationId);
	}
}

function applyProjectionEntry(
	entry: Entry,
	state: ProjectionFoldState,
	boundaries: ResolvedBoundaries,
	indexes: Map<string, number>,
): void {
	if (isObservationsRecordedEntry(entry) && isCoveredAtOrBefore(entry, indexes, boundaries.observations)) {
		appendUniqueById(state.observations, state.observationsById, entry.data.observations);
		return;
	}
	if (isReflectionsRecordedEntry(entry) && isCoveredAtOrBefore(entry, indexes, boundaries.reflections)) {
		appendReflectionsForProjection(state, entry.data.reflections);
		return;
	}
	applyProjectionMaintenanceEntry(entry, state, boundaries, indexes);
}

function foldProjection(entries: Entry[], options: ProjectionFoldOptions): Projection {
	const indexes = entryIndexById(entries);
	const boundaries: ResolvedBoundaries = {
		observations: boundaryIndex(entries, indexes, options.observationsBoundary),
		reflections: boundaryIndex(entries, indexes, options.reflectionsBoundary),
		drops: boundaryIndex(entries, indexes, options.dropsBoundary),
	};
	const state: ProjectionFoldState = {
		observations: [],
		reflections: [],
		observationsById: new Set<string>(),
		reflectionsById: new Set<string>(),
		droppedObservationIds: new Set<string>(),
		supersededReflectionIds: new Set<string>(),
	};

	for (const entry of entries) {
		applyProjectionEntry(entry, state, boundaries, indexes);
	}

	return {
		observations: state.observations.filter((observation) => !state.droppedObservationIds.has(observation.id)),
		reflections: state.reflections.filter((reflection) => !state.supersededReflectionIds.has(reflection.id)),
	};
}

function projectionFromMemoryDetails(details: MemoryDetails): Projection {
	return {
		observations: [...details.observations],
		reflections: [...details.reflections],
	};
}

function latestAmnesiaCompactionDetails(entries: Entry[]): MemoryDetails | undefined {
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry.type !== "compaction") continue;
		if (isMemoryDetails(entry.details)) return entry.details;
	}
	return undefined;
}

export function fullProjection(entries: Entry[], upToEntryId?: string): Projection {
	const boundary = upToEntryId ? entryBoundary(upToEntryId) : tipBoundary();
	return foldProjection(entries, {
		observationsBoundary: boundary,
		reflectionsBoundary: boundary,
		dropsBoundary: boundary,
	});
}

export function visibleProjection(entries: Entry[], upToEntryId?: string): Projection {
	if (!upToEntryId) {
		const details = latestAmnesiaCompactionDetails(entries);
		return details ? projectionFromMemoryDetails(details) : { observations: [], reflections: [] };
	}

	return buildCompactionProjection(entries, upToEntryId, { observationsPoolMaxTokens: Number.POSITIVE_INFINITY });
}

function fullFoldBoundaryForEntry(entry: Entry, indexes: Map<string, number>): string | undefined {
	if (entry.type !== "compaction" || !isMemoryDetails(entry.details) || !entry.details.fullFold) return undefined;
	// Prefer the recorded fold boundary: when the hook retained unobserved
	// source, the fold went through a different entry than the retention
	// boundary, and drops/reflections were applied through the former.
	const foldThroughId = entry.details.foldThroughEntryId;
	if (foldThroughId && indexes.has(foldThroughId)) return foldThroughId;
	return entry.firstKeptEntryId && indexes.has(entry.firstKeptEntryId) ? entry.firstKeptEntryId : undefined;
}

export function latestFullFoldBoundaryId(entries: Entry[]): string | undefined {
	const indexes = entryIndexById(entries);
	for (let i = entries.length - 1; i >= 0; i--) {
		const boundaryId = fullFoldBoundaryForEntry(entries[i], indexes);
		if (boundaryId) return boundaryId;
	}
	return undefined;
}

/**
 * Every compaction is a full fold (D-54): observations, reflections, and drops
 * are always applied through the fold boundary, regardless of the observation
 * pool budget. `config` is kept for call-site compatibility and is unused.
 */
export function buildCompactionProjection(
	entries: Entry[],
	firstKeptEntryId: string,
	_config: CompactionProjectionConfig,
): CompactionProjection {
	const projection = fullProjection(entries, firstKeptEntryId);

	const details: MemoryDetails = {
		type: AMNESIA_FOLDED,
		version: 1,
		fullFold: true,
		observations: projection.observations,
		reflections: projection.reflections,
		foldThroughEntryId: firstKeptEntryId,
	};

	return {
		fullFold: true,
		observations: projection.observations,
		reflections: projection.reflections,
		details,
	};
}

export function diffProjection(visible: Projection, full: Projection): ProjectionDiff {
	const visibleObservationIds = new Set(visible.observations.map((observation) => observation.id));
	const fullObservationIds = new Set(full.observations.map((observation) => observation.id));
	const visibleReflectionIds = new Set(visible.reflections.map((reflection) => reflection.id));

	return {
		observationsOnlyInFull: full.observations.filter((observation) => !visibleObservationIds.has(observation.id)),
		reflectionsOnlyInFull: full.reflections.filter((reflection) => !visibleReflectionIds.has(reflection.id)),
		droppedOnlyInFull: visible.observations.filter((observation) => !fullObservationIds.has(observation.id)),
	};
}
