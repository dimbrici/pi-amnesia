import {
	AMNESIA_OBSERVATIONS_DROPPED,
	AMNESIA_OBSERVATIONS_RECORDED,
	AMNESIA_REFLECTIONS_RECORDED,
	AMNESIA_REFLECTIONS_SUPERSEDED,
	type Entry,
	isObservationsDroppedData,
	isObservationsRecordedData,
	isReflectionsRecordedData,
	isReflectionsSupersededData,
	type Observation,
	type Reflection,
	type ReflectionSupersession,
} from "./types.js";

export type FoldLedgerOptions = {
	/** Fold entries from branch root through this entry id, inclusive. Omit to fold through branch tip. */
	upToEntryId?: string;
};

export type FoldedLedger = {
	/** All first-valid observation records encountered through the fold boundary, including dropped observations. */
	observations: Observation[];
	/** Observation records not tombstoned by a folded drop entry. */
	activeObservations: Observation[];
	/** Tombstoned observation ids, including ids that may not have a corresponding folded observation. */
	droppedObservationIds: Set<string>;
	/** All first-valid reflection records encountered through the fold boundary. */
	reflections: Reflection[];
	/** Reflection records not superseded by a folded supersession entry (D-22). */
	activeReflections: Reflection[];
	/** Superseded reflection ids, including ids that may not have a corresponding folded reflection. */
	supersededReflectionIds: Set<string>;
	/** First-valid supersession per superseded reflection id (D-22). */
	supersessionsById: Map<string, ReflectionSupersession>;
	/** All first-valid observation records by id, including dropped observations. */
	observationsById: Map<string, Observation>;
	/** All first-valid reflection records by id. */
	reflectionsById: Map<string, Reflection>;
};

function foldEndIndex(entries: Entry[], upToEntryId: string | undefined): number {
	if (!upToEntryId) return entries.length - 1;
	const idx = entries.findIndex((entry) => entry.id === upToEntryId);
	return idx === -1 ? entries.length - 1 : idx;
}

function isCustomEntry(entry: Entry, customType: string): boolean {
	return entry.type === "custom" && entry.customType === customType;
}

function addFirstById<T extends { id: string }>(target: Map<string, T>, items: T[]): void {
	for (const item of items) {
		if (!target.has(item.id)) target.set(item.id, item);
	}
}

type LedgerFoldState = {
	observationsById: Map<string, Observation>;
	reflectionsById: Map<string, Reflection>;
	droppedObservationIds: Set<string>;
	supersededReflectionIds: Set<string>;
	supersessionsById: Map<string, ReflectionSupersession>;
};

function applyReflectionsRecorded(reflections: Reflection[], state: LedgerFoldState): void {
	for (const reflection of reflections) {
		if (state.supersededReflectionIds.delete(reflection.id)) {
			state.supersessionsById.delete(reflection.id);
			state.reflectionsById.set(reflection.id, reflection);
			continue;
		}
		if (!state.reflectionsById.has(reflection.id)) state.reflectionsById.set(reflection.id, reflection);
	}
}

function applyReflectionsSuperseded(entry: Entry, state: LedgerFoldState): void {
	if (!isCustomEntry(entry, AMNESIA_REFLECTIONS_SUPERSEDED)) return;
	if (!isReflectionsSupersededData(entry.data)) return;
	for (const supersession of entry.data.supersessions) {
		state.supersededReflectionIds.add(supersession.supersededId);
		if (!state.supersessionsById.has(supersession.supersededId)) {
			state.supersessionsById.set(supersession.supersededId, supersession);
		}
	}
}

function applyLedgerEntry(entry: Entry, state: LedgerFoldState): void {
	if (isCustomEntry(entry, AMNESIA_OBSERVATIONS_RECORDED)) {
		if (isObservationsRecordedData(entry.data)) addFirstById(state.observationsById, entry.data.observations);
		return;
	}
	if (isCustomEntry(entry, AMNESIA_REFLECTIONS_RECORDED)) {
		if (isReflectionsRecordedData(entry.data)) applyReflectionsRecorded(entry.data.reflections, state);
		return;
	}
	if (isCustomEntry(entry, AMNESIA_OBSERVATIONS_DROPPED) && isObservationsDroppedData(entry.data)) {
		for (const observationId of entry.data.observationIds) state.droppedObservationIds.add(observationId);
		return;
	}
	applyReflectionsSuperseded(entry, state);
}

/**
 * Fold valid V3 memory ledger entries from the branch root through the target entry.
 *
 * Unknown custom entries, old V2 entries, invalid V3-shaped data, and compaction details are ignored.
 * Observations and reflections use first-valid-record-wins semantics. Drops are tombstones and are
 * retained even when the dropped id is unknown at the time of folding.
 */
export function foldLedger(entries: Entry[], options: FoldLedgerOptions = {}): FoldedLedger {
	const state: LedgerFoldState = {
		observationsById: new Map<string, Observation>(),
		reflectionsById: new Map<string, Reflection>(),
		droppedObservationIds: new Set<string>(),
		supersededReflectionIds: new Set<string>(),
		supersessionsById: new Map<string, ReflectionSupersession>(),
	};
	const endIdx = foldEndIndex(entries, options.upToEntryId);

	for (let i = 0; i <= endIdx; i++) {
		const entry = entries[i];
		if (entry) applyLedgerEntry(entry, state);
	}

	const observations = Array.from(state.observationsById.values());
	const activeObservations = observations.filter((observation) => !state.droppedObservationIds.has(observation.id));
	const reflections = Array.from(state.reflectionsById.values());
	const activeReflections = reflections.filter((reflection) => !state.supersededReflectionIds.has(reflection.id));

	return {
		observations,
		activeObservations,
		droppedObservationIds: state.droppedObservationIds,
		reflections,
		activeReflections,
		supersededReflectionIds: state.supersededReflectionIds,
		supersessionsById: state.supersessionsById,
		observationsById: state.observationsById,
		reflectionsById: state.reflectionsById,
	};
}
