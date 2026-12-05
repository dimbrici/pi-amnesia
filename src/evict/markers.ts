import type { Observation } from "../session-ledger/index.js";

/** Every eviction marker starts with this, so the guard and the planner can recognise one. */
export const AMNESIA_PREFIX = "[amnesia ";

/** Observations quoted in full inside one marker; further ones are referenced by id only. */
export const MARKER_MAX_QUOTED_OBSERVATIONS = 3;
/** Characters of one quoted observation kept in a marker. */
export const MARKER_MAX_OBSERVATION_CHARS = 400;

export type EvictedSource = {
	entryId: string;
	toolName: string;
	lines: number;
	chars: number;
};

export function isAmnesiaText(text: unknown): boolean {
	return typeof text === "string" && text.startsWith(AMNESIA_PREFIX);
}

function clip(text: string, max: number): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/**
 * The text an evicted tool result shows instead of its output. It names the entry id the
 * model passes to recall, and carries what the observer wrote about the output, so most
 * turns never need the recall. `alreadyQuoted` holds observation ids quoted by earlier
 * markers in context: those are referenced by id, not repeated.
 */
export function buildMarker(source: EvictedSource, observations: Observation[], alreadyQuoted: ReadonlySet<string>): string {
	const head = `${AMNESIA_PREFIX}${source.toolName} output evicted: ${source.lines} lines, ${source.chars} chars · recall id=${source.entryId}]`;
	if (observations.length === 0) {
		return `${head}\nNo observation recorded for this output. Recall the id if you need it.`;
	}
	const quoted: string[] = [];
	const referenced: string[] = [];
	for (const observation of observations) {
		if (alreadyQuoted.has(observation.id) || quoted.length >= MARKER_MAX_QUOTED_OBSERVATIONS) {
			referenced.push(observation.id);
			continue;
		}
		quoted.push(`- [${observation.id}] ${clip(observation.content, MARKER_MAX_OBSERVATION_CHARS)}`);
	}
	const lines = [head];
	if (quoted.length > 0) lines.push("What it showed:", ...quoted);
	if (referenced.length > 0) lines.push(`Also covered by: ${referenced.join(", ")}`);
	return lines.join("\n");
}

/** Observation ids quoted (not merely referenced) in a marker. */
export function quotedObservationIds(marker: string): string[] {
	const ids: string[] = [];
	for (const match of marker.matchAll(/^- \[([a-f0-9]{12})\] /gm)) ids.push(match[1]);
	return ids;
}
