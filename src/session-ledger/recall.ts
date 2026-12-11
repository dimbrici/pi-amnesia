import {
	type Entry,
	isObservationsDroppedEntry,
	isObservationsRecordedEntry,
	isReflectionsRecordedEntry,
	isReflectionsSupersededEntry,
	type Observation,
	type Reflection,
	type ReflectionSupersession,
} from "./types.js";

const SOURCE_TYPES = new Set(["message", "custom_message", "branch_summary"]);

export type { Entry, Observation, Reflection };

type ObservationLedgerLocation = {
	entryId: string;
	entryIndex: number;
	recordIndex: number;
};

type ReflectionLedgerLocation = {
	entryId: string;
	entryIndex: number;
	recordIndex: number;
};

export type RecalledObservation = {
	observation: Observation;
	observationEntryId: string;
	observationRecordIndex: number;
	status: "active" | "dropped";
	sourceEntryIds: string[];
	sourceEntries: Entry[];
	missingSourceEntryIds: string[];
	nonSourceEntryIds: string[];
};

export type RecalledReflection = {
	reflection: Reflection;
	reflectionEntryId: string;
	reflectionRecordIndex: number;
	status: "active" | "superseded";
	replacedById?: string;
	supersessionReason?: string;
};

export type RecallResult =
	| {
			status: "not_found";
			memoryId: string;
			kind: undefined;
			reflections: [];
			observations: [];
			sourceEntries: [];
			missingSourceEntryIds: [];
			nonSourceEntryIds: [];
			missingSupportingObservationIds: [];
			collision: false;
			partial: false;
	  }
	| {
			status: "found";
			memoryId: string;
			kind: "observation" | "reflection" | "mixed";
			reflections: RecalledReflection[];
			observations: RecalledObservation[];
			sourceEntries: Entry[];
			missingSourceEntryIds: string[];
			nonSourceEntryIds: string[];
			missingSupportingObservationIds: string[];
			collision: boolean;
			partial: boolean;
	  };

type IndexedObservation = ObservationLedgerLocation & { observation: Observation };
type IndexedReflection = ReflectionLedgerLocation & { reflection: Reflection };

function isSourceEntry(entry: Entry): boolean {
	return SOURCE_TYPES.has(entry.type);
}

function uniqueById(entries: Entry[]): Entry[] {
	const seen = new Set<string>();
	const result: Entry[] = [];
	for (const entry of entries) {
		if (seen.has(entry.id)) continue;
		seen.add(entry.id);
		result.push(entry);
	}
	return result;
}

function uniqueStrings(values: string[]): string[] {
	return Array.from(new Set(values));
}

function indexReflectionsSupersessions(entry: Entry, supersessionsById: Map<string, ReflectionSupersession>): void {
	if (!isReflectionsSupersededEntry(entry)) return;
	for (const supersession of entry.data.supersessions) {
		if (!supersessionsById.has(supersession.supersededId)) {
			supersessionsById.set(supersession.supersededId, supersession);
		}
	}
}

function indexLedger(entries: Entry[]): {
	observations: IndexedObservation[];
	reflections: IndexedReflection[];
	droppedIds: Set<string>;
	supersessionsById: Map<string, ReflectionSupersession>;
} {
	const observations: IndexedObservation[] = [];
	const reflections: IndexedReflection[] = [];
	const droppedIds = new Set<string>();
	const supersessionsById = new Map<string, ReflectionSupersession>();

	for (let entryIndex = 0; entryIndex < entries.length; entryIndex++) {
		const entry = entries[entryIndex];
		if (isObservationsRecordedEntry(entry)) {
			entry.data.observations.forEach((observation, recordIndex) => {
				observations.push({ observation, entryId: entry.id, entryIndex, recordIndex });
			});
			continue;
		}
		if (isReflectionsRecordedEntry(entry)) {
			entry.data.reflections.forEach((reflection, recordIndex) => {
				supersessionsById.delete(reflection.id);
				reflections.push({ reflection, entryId: entry.id, entryIndex, recordIndex });
			});
			continue;
		}
		if (isObservationsDroppedEntry(entry)) {
			for (const id of entry.data.observationIds) droppedIds.add(id);
		}
		indexReflectionsSupersessions(entry, supersessionsById);
	}

	return { observations, reflections, droppedIds, supersessionsById };
}

function resolveObservationSources(
	entries: Entry[],
	observation: Observation,
	location: ObservationLedgerLocation,
): RecalledObservation {
	const sourceEntryIds = uniqueStrings(observation.sourceEntryIds);
	const byId = new Map(entries.map((entry) => [entry.id, entry]));
	const sourceEntries: Entry[] = [];
	const missingSourceEntryIds: string[] = [];
	const nonSourceEntryIds: string[] = [];

	for (const sourceEntryId of sourceEntryIds) {
		const sourceEntry = byId.get(sourceEntryId);
		if (!sourceEntry) {
			missingSourceEntryIds.push(sourceEntryId);
			continue;
		}
		if (!isSourceEntry(sourceEntry)) {
			nonSourceEntryIds.push(sourceEntryId);
			continue;
		}
		sourceEntries.push(sourceEntry);
	}

	return {
		observation,
		observationEntryId: location.entryId,
		observationRecordIndex: location.recordIndex,
		status: "active",
		sourceEntryIds,
		sourceEntries,
		missingSourceEntryIds,
		nonSourceEntryIds,
	};
}

function notFound(memoryId: string): RecallResult {
	return {
		status: "not_found",
		memoryId,
		kind: undefined,
		reflections: [],
		observations: [],
		sourceEntries: [],
		missingSourceEntryIds: [],
		nonSourceEntryIds: [],
		missingSupportingObservationIds: [],
		collision: false,
		partial: false,
	};
}

function firstObservationById(indexedObservations: IndexedObservation[]): Map<string, IndexedObservation> {
	const byId = new Map<string, IndexedObservation>();
	for (const indexed of indexedObservations) {
		if (!byId.has(indexed.observation.id)) byId.set(indexed.observation.id, indexed);
	}
	return byId;
}

function classifyRecallKind(directCount: number, reflectionCount: number): "observation" | "reflection" | "mixed" {
	if (directCount > 0 && reflectionCount > 0) return "mixed";
	return reflectionCount > 0 ? "reflection" : "observation";
}

function collectSupportingObservations(
	reflectionMatches: IndexedReflection[],
	observationsById: ReadonlyMap<string, IndexedObservation>,
	addObservation: (indexed: IndexedObservation) => void,
): string[] {
	const missing: string[] = [];
	for (const { reflection } of reflectionMatches) {
		for (const observationId of uniqueStrings(reflection.supportingObservationIds)) {
			const indexed = observationsById.get(observationId);
			if (!indexed) {
				missing.push(observationId);
				continue;
			}
			addObservation(indexed);
		}
	}
	return uniqueStrings(missing);
}

function resolveRecalledReflection(
	reflection: Reflection,
	entryId: string,
	recordIndex: number,
	supersessions: ReadonlyMap<string, ReflectionSupersession>,
): RecalledReflection {
	const supersession = supersessions.get(reflection.id);
	if (!supersession) {
		return { reflection, reflectionEntryId: entryId, reflectionRecordIndex: recordIndex, status: "active" };
	}
	return {
		reflection,
		reflectionEntryId: entryId,
		reflectionRecordIndex: recordIndex,
		status: "superseded",
		...(supersession.replacedById ? { replacedById: supersession.replacedById } : {}),
		...(supersession.reason ? { supersessionReason: supersession.reason } : {}),
	};
}

export function recallMemorySources(entries: Entry[], memoryId: string): RecallResult {
	const {
		observations: indexedObservations,
		reflections: indexedReflections,
		droppedIds,
		supersessionsById,
	} = indexLedger(entries);
	const directObservationMatches = indexedObservations.filter(({ observation }) => observation.id === memoryId);
	const reflectionMatches = indexedReflections.filter(({ reflection }) => reflection.id === memoryId);

	if (directObservationMatches.length === 0 && reflectionMatches.length === 0) return notFound(memoryId);

	const recalledByKey = new Map<string, RecalledObservation>();
	const addObservation = (indexed: IndexedObservation): void => {
		const key = `${indexed.entryId}:${indexed.recordIndex}`;
		if (recalledByKey.has(key)) return;
		const recalled = resolveObservationSources(entries, indexed.observation, indexed);
		recalled.status = droppedIds.has(indexed.observation.id) ? "dropped" : "active";
		recalledByKey.set(key, recalled);
	};

	for (const match of directObservationMatches) addObservation(match);
	const missingSupportingObservationIds = collectSupportingObservations(
		reflectionMatches,
		firstObservationById(indexedObservations),
		addObservation,
	);

	const recalledObservations = Array.from(recalledByKey.values());
	const recalledReflections: RecalledReflection[] = reflectionMatches.map(({ reflection, entryId, recordIndex }) =>
		resolveRecalledReflection(reflection, entryId, recordIndex, supersessionsById),
	);
	const sourceEntries = uniqueById(recalledObservations.flatMap((match) => match.sourceEntries));
	const missingSourceEntryIds = uniqueStrings(recalledObservations.flatMap((match) => match.missingSourceEntryIds));
	const nonSourceEntryIds = uniqueStrings(recalledObservations.flatMap((match) => match.nonSourceEntryIds));
	const matchCount = directObservationMatches.length + reflectionMatches.length;

	return {
		status: "found",
		memoryId,
		kind: classifyRecallKind(directObservationMatches.length, reflectionMatches.length),
		reflections: recalledReflections,
		observations: recalledObservations,
		sourceEntries,
		missingSourceEntryIds,
		nonSourceEntryIds,
		missingSupportingObservationIds,
		collision: matchCount > 1,
		partial:
			missingSourceEntryIds.length > 0 || nonSourceEntryIds.length > 0 || missingSupportingObservationIds.length > 0,
	};
}
