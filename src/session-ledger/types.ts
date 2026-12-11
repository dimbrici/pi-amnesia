export const AMNESIA_OBSERVATIONS_RECORDED = "amnesia.observations.recorded";
export const AMNESIA_REFLECTIONS_RECORDED = "amnesia.reflections.recorded";
export const AMNESIA_OBSERVATIONS_DROPPED = "amnesia.observations.dropped";
export const AMNESIA_REFLECTIONS_SUPERSEDED = "amnesia.reflections.superseded";
export const AMNESIA_FOLDED = "amnesia.folded";

export const RELEVANCE_VALUES = ["low", "medium", "high", "critical"] as const;
export type Relevance = (typeof RELEVANCE_VALUES)[number];

export const MEMORY_ID_PATTERN = /^[a-f0-9]{12}$/;

export const OBSERVATION_TAGS = ["correction"] as const;
export type ObservationTag = (typeof OBSERVATION_TAGS)[number];

export type Entry = {
	type: string;
	id: string;
	timestamp?: string;
	message?: unknown;
	content?: unknown;
	customType?: string;
	summary?: unknown;
	fromId?: string;
	data?: unknown;
	details?: unknown;
	firstKeptEntryId?: string;
};

export type Observation = {
	id: string;
	content: string;
	timestamp: string;
	relevance: Relevance;
	sourceEntryIds: string[];
	tokenCount: number;
	/** Optional labels such as `"correction"` (D-43). Omitted when empty. */
	tags?: ObservationTag[];
};

export type Reflection = {
	id: string;
	content: string;
	supportingObservationIds: string[];
	tokenCount: number;
	/**
	 * Newest timestamp among the supporting observations (D-22). Derived from
	 * the ledger, never from wall-clock time; omitted when no supporting
	 * observation carries one.
	 */
	timestamp?: string;
};

export type ObservationsRecordedEntryData = {
	observations: Observation[];
	coversUpToId: string;
};

export type ReflectionsRecordedEntryData = {
	reflections: Reflection[];
	coversUpToId: string;
};

export type ObservationsDroppedEntryData = {
	observationIds: string[];
	coversUpToId: string;
};

/**
 * D-22: a reflection is superseded by another reflection (replaced) or
 * retracted (no `replacedById`). Optional `reason` explains the change.
 */
export type ReflectionSupersession = {
	supersededId: string;
	replacedById?: string;
	reason?: string;
};

export type ReflectionsSupersededEntryData = {
	supersessions: ReflectionSupersession[];
	coversUpToId: string;
};

export type MemoryDetails = {
	type: typeof AMNESIA_FOLDED;
	version: 1;
	fullFold: boolean;
	observations: Observation[];
	reflections: Reflection[];
	/**
	 * Entry through which this summary folded the ledger. Differs from the
	 * compaction's `firstKeptEntryId` when the hook moved the cut to retain
	 * unobserved source. A later compaction uses it as the maintenance boundary
	 * for drops and reflections, so it applies exactly what this fold applied.
	 */
	foldThroughEntryId?: string;
	/** Files read (and not modified) through this compaction; Pi's `CompactionDetails` shape. */
	readFiles?: string[];
	/** Files written or edited through this compaction; Pi's `CompactionDetails` shape. */
	modifiedFiles?: string[];
};

export type AmnesiaLedgerCustomType =
	| typeof AMNESIA_OBSERVATIONS_RECORDED
	| typeof AMNESIA_REFLECTIONS_RECORDED
	| typeof AMNESIA_OBSERVATIONS_DROPPED
	| typeof AMNESIA_REFLECTIONS_SUPERSEDED;

export function isRelevance(value: unknown): value is Relevance {
	return typeof value === "string" && (RELEVANCE_VALUES as readonly string[]).includes(value);
}

export function isNonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.length > 0;
}

export function isNonEmptyStringArray(value: unknown): value is string[] {
	return Array.isArray(value) && value.length > 0 && value.every(isNonEmptyString);
}

export function isObservationTag(value: unknown): value is ObservationTag {
	return typeof value === "string" && (OBSERVATION_TAGS as readonly string[]).includes(value);
}

export function isMemoryId(value: unknown): value is string {
	return typeof value === "string" && MEMORY_ID_PATTERN.test(value);
}

function isTokenCount(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object";
}

function isOptionalNonEmptyString(value: unknown): boolean {
	return value === undefined || isNonEmptyString(value);
}

function isOptionalObservationTags(value: unknown): value is ObservationTag[] | undefined {
	if (value === undefined) return true;
	return Array.isArray(value) && value.every(isObservationTag);
}

export function isObservation(value: unknown): value is Observation {
	if (!isPlainRecord(value)) return false;
	return (
		isMemoryId(value.id) &&
		isNonEmptyString(value.content) &&
		isNonEmptyString(value.timestamp) &&
		isRelevance(value.relevance) &&
		isNonEmptyStringArray(value.sourceEntryIds) &&
		isTokenCount(value.tokenCount) &&
		isOptionalObservationTags(value.tags)
	);
}

export function isReflection(value: unknown): value is Reflection {
	if (!isPlainRecord(value)) return false;
	return (
		isMemoryId(value.id) &&
		isNonEmptyString(value.content) &&
		!/\r|\n/.test(value.content) &&
		isNonEmptyStringArray(value.supportingObservationIds) &&
		isTokenCount(value.tokenCount) &&
		isOptionalNonEmptyString(value.timestamp)
	);
}

const CONCRETE_TIMESTAMP_PATTERN = /^[0-9]{4}-[0-9]{2}-[0-9]{2}/;

/**
 * Dated reflections (D-22): the reflection inherits the newest concrete
 * timestamp among its supporting observations, taken lexicographically
 * (ISO-style stamps sort correctly) and never from wall-clock time. Unknown
 * placeholder timestamps (e.g. `"????-??-?? ??:??"`) are ignored. Returns
 * undefined when no supporting observation carries a concrete timestamp.
 */
export function deriveReflectionTimestamp(
	supportingObservationIds: readonly string[],
	observationsById: ReadonlyMap<string, Pick<Observation, "timestamp">>,
): string | undefined {
	let newest: string | undefined;
	for (const id of supportingObservationIds) {
		const timestamp = observationsById.get(id)?.timestamp;
		if (
			isNonEmptyString(timestamp) &&
			CONCRETE_TIMESTAMP_PATTERN.test(timestamp) &&
			(newest === undefined || timestamp > newest)
		) {
			newest = timestamp;
		}
	}
	return newest;
}

export function isObservationsRecordedData(value: unknown): value is ObservationsRecordedEntryData {
	if (!isPlainRecord(value)) return false;
	return (
		Array.isArray(value.observations) &&
		value.observations.length > 0 &&
		value.observations.every(isObservation) &&
		isNonEmptyString(value.coversUpToId)
	);
}

export function isReflectionsRecordedData(value: unknown): value is ReflectionsRecordedEntryData {
	if (!isPlainRecord(value)) return false;
	return (
		Array.isArray(value.reflections) &&
		value.reflections.length > 0 &&
		value.reflections.every(isReflection) &&
		isNonEmptyString(value.coversUpToId)
	);
}

export function isObservationsDroppedData(value: unknown): value is ObservationsDroppedEntryData {
	if (!isPlainRecord(value)) return false;
	return isNonEmptyStringArray(value.observationIds) && isNonEmptyString(value.coversUpToId);
}

function isOptionalMemoryId(value: unknown): boolean {
	return value === undefined || isMemoryId(value);
}

function isOptionalSingleLineString(value: unknown): boolean {
	return value === undefined || (isNonEmptyString(value) && !/\r|\n/.test(value));
}

export function isReflectionSupersession(value: unknown): value is ReflectionSupersession {
	if (!isPlainRecord(value)) return false;
	return (
		isMemoryId(value.supersededId) &&
		isOptionalMemoryId(value.replacedById) &&
		value.replacedById !== value.supersededId &&
		isOptionalSingleLineString(value.reason)
	);
}

export function isReflectionsSupersededData(value: unknown): value is ReflectionsSupersededEntryData {
	if (!isPlainRecord(value)) return false;
	return (
		Array.isArray(value.supersessions) &&
		value.supersessions.length > 0 &&
		value.supersessions.every(isReflectionSupersession) &&
		isNonEmptyString(value.coversUpToId)
	);
}

export function isReflectionsSupersededEntry(entry: Entry): entry is Entry & {
	type: "custom";
	customType: typeof AMNESIA_REFLECTIONS_SUPERSEDED;
	data: ReflectionsSupersededEntryData;
} {
	return (
		entry.type === "custom" &&
		entry.customType === AMNESIA_REFLECTIONS_SUPERSEDED &&
		isReflectionsSupersededData(entry.data)
	);
}

export function isMemoryDetails(value: unknown): value is MemoryDetails {
	if (!isPlainRecord(value)) return false;
	return (
		value.type === AMNESIA_FOLDED &&
		value.version === 1 &&
		typeof value.fullFold === "boolean" &&
		Array.isArray(value.observations) &&
		value.observations.every(isObservation) &&
		Array.isArray(value.reflections) &&
		value.reflections.every(isReflection) &&
		(value.foldThroughEntryId === undefined || typeof value.foldThroughEntryId === "string")
	);
}

export function isObservationsRecordedEntry(entry: Entry): entry is Entry & {
	type: "custom";
	customType: typeof AMNESIA_OBSERVATIONS_RECORDED;
	data: ObservationsRecordedEntryData;
} {
	return (
		entry.type === "custom" &&
		entry.customType === AMNESIA_OBSERVATIONS_RECORDED &&
		isObservationsRecordedData(entry.data)
	);
}

export function isReflectionsRecordedEntry(entry: Entry): entry is Entry & {
	type: "custom";
	customType: typeof AMNESIA_REFLECTIONS_RECORDED;
	data: ReflectionsRecordedEntryData;
} {
	return (
		entry.type === "custom" &&
		entry.customType === AMNESIA_REFLECTIONS_RECORDED &&
		isReflectionsRecordedData(entry.data)
	);
}

export function isObservationsDroppedEntry(entry: Entry): entry is Entry & {
	type: "custom";
	customType: typeof AMNESIA_OBSERVATIONS_DROPPED;
	data: ObservationsDroppedEntryData;
} {
	return (
		entry.type === "custom" &&
		entry.customType === AMNESIA_OBSERVATIONS_DROPPED &&
		isObservationsDroppedData(entry.data)
	);
}

export function buildObservationsRecordedData(
	observations: Observation[],
	coversUpToId: string,
): ObservationsRecordedEntryData | undefined {
	if (observations.length === 0 || !isNonEmptyString(coversUpToId)) return undefined;
	return { observations, coversUpToId };
}

export function buildReflectionsRecordedData(
	reflections: Reflection[],
	coversUpToId: string,
): ReflectionsRecordedEntryData | undefined {
	if (reflections.length === 0 || !isNonEmptyString(coversUpToId)) return undefined;
	return { reflections, coversUpToId };
}

export function buildObservationsDroppedData(
	observationIds: string[],
	coversUpToId: string,
): ObservationsDroppedEntryData | undefined {
	if (observationIds.length === 0 || !isNonEmptyString(coversUpToId)) return undefined;
	return { observationIds, coversUpToId };
}

export function buildReflectionsSupersededData(
	supersessions: ReflectionSupersession[],
	coversUpToId: string,
): ReflectionsSupersededEntryData | undefined {
	if (supersessions.length === 0 || !isNonEmptyString(coversUpToId)) return undefined;
	return { supersessions, coversUpToId };
}
