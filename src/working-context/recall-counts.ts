import { type Entry, isMemoryId } from "../session-ledger/types.js";
import { isPlainRecord } from "./types.js";

function addIdsFromReflections(items: unknown, ids: Set<string>): void {
	if (!Array.isArray(items)) return;
	for (const item of items) {
		if (isPlainRecord(item) && isMemoryId(item.id)) ids.add(item.id);
	}
}

function addIdsFromDirectMatches(matches: unknown, ids: Set<string>): void {
	if (!Array.isArray(matches)) return;
	for (const match of matches) {
		if (!isPlainRecord(match) || !isPlainRecord(match.observation)) continue;
		if (isMemoryId(match.observation.id)) ids.add(match.observation.id);
	}
}

function collectMatchedMemoryIds(details: Record<string, unknown>): Set<string> {
	const ids = new Set<string>();
	if (isMemoryId(details.memoryId)) ids.add(details.memoryId);
	addIdsFromReflections(details.reflections, ids);
	addIdsFromDirectMatches(details.directObservationMatches, ids);
	return ids;
}

function recallToolResultDetails(entry: Entry): Record<string, unknown> | undefined {
	if (entry.type !== "message" || !isPlainRecord(entry.message)) return undefined;
	if (entry.message.role !== "toolResult" || entry.message.toolName !== "recall") return undefined;
	if (!isPlainRecord(entry.message.details)) return undefined;
	if (entry.message.details.status === "not_found" || entry.message.details.status === "invalid_id") return undefined;
	return entry.message.details;
}

/**
 * Count how many times each 12-hex memory id was successfully recalled on the
 * current branch (D-29). Derived purely from existing `recall` tool results so
 * no extra ledger entries are needed.
 */
export function countRecallsByMemoryId(entries: readonly Entry[]): Map<string, number> {
	const counts = new Map<string, number>();
	for (const entry of entries) {
		const details = recallToolResultDetails(entry);
		if (!details) continue;
		for (const id of collectMatchedMemoryIds(details)) {
			counts.set(id, (counts.get(id) ?? 0) + 1);
		}
	}
	return counts;
}
