import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { Message, ToolResultMessage } from "@earendil-works/pi-ai";
import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { normalizeId } from "../guard/retrieve.js";
import { Store } from "../guard/store.js";
import { formatRecallTimestamp, renderRecallSourceEntries, renderRecallSourceEntry } from "../serialize.js";
import type { Observation, Reflection } from "../session-ledger/index.js";
import {
	type Entry,
	type RecalledObservation,
	type RecalledReflection,
	type RecallResult,
	recallMemorySources,
} from "../session-ledger/recall.js";
import { estimateEntryTokens } from "../tokens.js";
import { MAX_RECALL_QUERY_LENGTH, RECALL_TOOL_NAME, recallText, searchRecallText } from "./recall-text.js";
import {
	formatRecallCallForTui,
	formatRecallHeaderForTui,
	formatRecallRenderedResultForTui,
	formatRecallResultForTui,
} from "./recall-tui.js";

export {
	formatRecallCallForTui,
	formatRecallHeaderForTui,
	formatRecallRenderedResultForTui,
	formatRecallResultForTui,
	RECALL_TOOL_NAME,
};

const MEMORY_ID_PATTERN = /^[a-f0-9]{12}$/;

export type RecallToolStatus = "ok" | "partial" | "invalid_id" | "not_found" | "no_source" | "source_unavailable";

export type ObservationDetails = Pick<Observation, "id" | "content" | "timestamp" | "relevance"> & {
	status?: "active" | "dropped";
};
export type ReflectionDetails = Pick<Reflection, "id" | "content" | "supportingObservationIds"> & {
	reflectionIndex: number;
	status?: "active" | "superseded";
	replacedById?: string;
	supersessionReason?: string;
};

export type RecallSourceEntryDetails = {
	id: string;
	origin: string;
	timestamp: string;
	tokens: number;
	qualifiers: string[];
	content?: string;
};

type RecallMatchDetails = {
	status: "active" | "dropped" | "source_unavailable" | "no_source";
	observationEntryId: string;
	observationRecordIndex: number;
	observation: ObservationDetails;
	sourceEntryIds?: string[];
	sourceEntries?: RecallSourceEntryDetails[];
	missingSourceEntryIds?: string[];
	nonSourceEntryIds?: string[];
	sourceCharacterCount?: number;
};

type RecallUnavailableSupportingObservationDetails = {
	observationId: string;
};

export type RecallToolDetails = {
	status: RecallToolStatus;
	memoryId: string;
	observationId: string;
	collision: boolean;
	partial: boolean;
	reflections: ReflectionDetails[];
	directObservationMatches: RecallMatchDetails[];
	observations: RecallMatchDetails[];
	matches: RecallMatchDetails[];
	sourceEntries: RecallSourceEntryDetails[];
	unavailableSupportingObservations: RecallUnavailableSupportingObservationDetails[];
	missingSourceEntryIds: string[];
	nonSourceEntryIds: string[];
	sourceCharacterCount?: number;
	message?: string;
};

function textContentBlocks(content: unknown): Array<Record<string, unknown>> {
	return Array.isArray(content)
		? content.filter((block): block is Record<string, unknown> => !!block && typeof block === "object")
		: [];
}

function uniqueStrings(items: string[]): string[] {
	return Array.from(new Set(items));
}

function assistantToolCallQualifiers(content: unknown): string[] {
	const toolCalls = uniqueStrings(
		textContentBlocks(content)
			.filter((block) => block.type === "toolCall" && typeof block.name === "string")
			.map((block) => block.name as string),
	);
	return toolCalls.length > 0 ? [`tool calls: ${toolCalls.join(", ")}`] : [];
}

function messageOriginAndQualifiers(
	msg: Message,
	entryTimestamp: string | undefined,
): { origin: string; timestamp: string; qualifiers: string[] } {
	const timestamp = formatRecallTimestamp(msg.timestamp, entryTimestamp);
	if (msg.role === "user") return { origin: "User", timestamp, qualifiers: [] };
	if (msg.role === "assistant") {
		return { origin: "Assistant", timestamp, qualifiers: assistantToolCallQualifiers(msg.content) };
	}
	const toolName = (msg as ToolResultMessage).toolName;
	const label = typeof toolName === "string" && toolName ? toolName : "unknown";
	return { origin: `Tool result: ${label}`, timestamp, qualifiers: [] };
}

function nonMessageOriginAndQualifiers(entry: Entry): { origin: string; timestamp: string; qualifiers: string[] } {
	const timestamp = formatRecallTimestamp(entry.timestamp);
	if (entry.type === "custom_message") {
		const qualifiers = typeof entry.customType === "string" && entry.customType ? [`custom: ${entry.customType}`] : [];
		return { origin: "Custom message", timestamp, qualifiers };
	}
	if (entry.type === "branch_summary") return { origin: "Branch summary", timestamp, qualifiers: [] };
	return { origin: entry.type || "Entry", timestamp, qualifiers: [] };
}

function sourceOriginAndQualifiers(entry: Entry): { origin: string; timestamp: string; qualifiers: string[] } {
	if (entry.type === "message" && entry.message && typeof entry.message === "object") {
		return messageOriginAndQualifiers(entry.message as Message, entry.timestamp);
	}
	return nonMessageOriginAndQualifiers(entry);
}

function renderSourceEntryContentOnly(entry: Entry): string | undefined {
	const rendered = renderRecallSourceEntry(entry);
	return rendered?.replace(/^\[[^\]]+\]:\s?/, "") || undefined;
}

function sourceEntryDetails(entry: Entry, includeContent: boolean): RecallSourceEntryDetails {
	const { origin, timestamp, qualifiers } = sourceOriginAndQualifiers(entry);
	const content = renderSourceEntryContentOnly(entry);
	return {
		id: entry.id,
		origin,
		timestamp,
		tokens: estimateEntryTokens(entry),
		qualifiers,
		...(includeContent && content ? { content } : {}),
	};
}

function observationDetails(observation: Observation, status?: "active" | "dropped"): ObservationDetails {
	return {
		id: observation.id,
		content: observation.content,
		timestamp: observation.timestamp,
		relevance: observation.relevance,
		...(status ? { status } : {}),
	};
}

function reflectionDetails(
	reflection: Reflection,
	reflectionIndex: number,
	match?: RecalledReflection,
): ReflectionDetails {
	return {
		id: reflection.id,
		content: reflection.content,
		supportingObservationIds: reflection.supportingObservationIds,
		reflectionIndex,
		...(match?.status ? { status: match.status } : {}),
		...(match?.replacedById ? { replacedById: match.replacedById } : {}),
		...(match?.supersessionReason ? { supersessionReason: match.supersessionReason } : {}),
	};
}

function observationMatchDetails(match: RecalledObservation, includeSourceContent = true): RecallMatchDetails {
	const unavailable = match.missingSourceEntryIds.length > 0 || match.nonSourceEntryIds.length > 0;
	const status = unavailable ? "source_unavailable" : match.sourceEntries.length === 0 ? "no_source" : match.status;
	return {
		status,
		observationEntryId: match.observationEntryId,
		observationRecordIndex: match.observationRecordIndex,
		observation: observationDetails(match.observation, match.status),
		sourceEntryIds: match.sourceEntryIds,
		sourceEntries: match.sourceEntries.map((entry) => sourceEntryDetails(entry, includeSourceContent)),
		missingSourceEntryIds: match.missingSourceEntryIds,
		nonSourceEntryIds: match.nonSourceEntryIds,
		sourceCharacterCount: renderRecallSourceEntries(match.sourceEntries).length,
	};
}

function textResult(text: string, details?: RecallToolDetails): AgentToolResult<RecallToolDetails | undefined> {
	return { content: [{ type: "text" as const, text }], details };
}

function emptyDetails(status: RecallToolStatus, memoryId: string, message: string): RecallToolDetails {
	return {
		status,
		memoryId,
		observationId: memoryId,
		collision: false,
		partial: false,
		reflections: [],
		directObservationMatches: [],
		observations: [],
		matches: [],
		sourceEntries: [],
		unavailableSupportingObservations: [],
		missingSourceEntryIds: [],
		nonSourceEntryIds: [],
		message,
	};
}

function hasNoResolvedSources(details: Omit<RecallToolDetails, "status">): boolean {
	return (
		details.observations.length > 0 &&
		details.sourceEntries.length === 0 &&
		details.matches.every((match) => (match.sourceEntries ?? []).length === 0)
	);
}

function aggregateStatus(details: Omit<RecallToolDetails, "status">): RecallToolStatus {
	if (details.partial) return "partial";
	const observationOnly = details.reflections.length === 0 && details.unavailableSupportingObservations.length === 0;
	if (!observationOnly) return "ok";
	if (details.observations.some((match) => match.status === "source_unavailable")) return "source_unavailable";
	return hasNoResolvedSources(details) ? "no_source" : "ok";
}

function friendlyNoSourceMessage(memoryId: string): string {
	return `Observation ${memoryId} has no source entries associated with it.`;
}

function friendlySourceUnavailableMessage(match: RecallMatchDetails): string {
	const missing =
		match.missingSourceEntryIds && match.missingSourceEntryIds.length > 0
			? ` missing: ${match.missingSourceEntryIds.join(", ")}`
			: "";
	const nonSource =
		match.nonSourceEntryIds && match.nonSourceEntryIds.length > 0
			? ` non-source: ${match.nonSourceEntryIds.join(", ")}`
			: "";
	return `Observation ${match.observation.id} has source entries associated, but some are unavailable on the current branch or are not source-renderable.${missing}${nonSource}`;
}

function supersessionStatusText(reflection: ReflectionDetails): string {
	const replaced = reflection.replacedById ? `replaced by ${reflection.replacedById}` : "retracted";
	const reason = reflection.supersessionReason ? ` (${reflection.supersessionReason})` : "";
	return `[superseded; ${replaced}]${reason}`;
}

function reflectionLineText(reflection: ReflectionDetails): string {
	if (reflection.status === "superseded") {
		return `[${reflection.id}] ${reflection.content} ${supersessionStatusText(reflection)}`;
	}
	return `[${reflection.id}] ${reflection.content}`;
}

function observationLineText(observation: ObservationDetails): string {
	const status = observation.status === "dropped" ? " [dropped]" : "";
	return `[${observation.id}]${status} ${observation.timestamp} [${observation.relevance}] ${observation.content}`;
}

function directObservationMatches(result: Extract<RecallResult, { status: "found" }>): RecalledObservation[] {
	return result.observations.filter((match) => match.observation.id === result.memoryId);
}

function renderObservationOnlyTextFromResult(result: Extract<RecallResult, { status: "found" }>): string {
	const sections: string[] = [];
	if (result.collision)
		sections.push(
			`Memory id ${result.memoryId} matched multiple observations; returning all matching source results from the current branch.`,
		);
	for (const match of directObservationMatches(result)) {
		if (match.status === "dropped")
			sections.push(`Observation ${match.observation.id} is dropped from active memory but remains recallable.`);
		if (match.missingSourceEntryIds.length > 0 || match.nonSourceEntryIds.length > 0) {
			sections.push(friendlySourceUnavailableMessage(observationMatchDetails(match, false)));
			continue;
		}
		if (match.sourceEntries.length === 0) {
			sections.push(friendlyNoSourceMessage(match.observation.id));
			continue;
		}
		const sourceText = renderRecallSourceEntries(match.sourceEntries);
		sections.push(
			sourceText.trim()
				? sourceText
				: `Observation ${match.observation.id} has source entries associated, but they rendered no text content.`,
		);
	}
	return sections.join("\n\n");
}

function unavailableSupportingLineText(item: RecallUnavailableSupportingObservationDetails): string {
	return `Supporting observation ${item.observationId} is unavailable on the current branch.`;
}

function unavailableSourceEntriesSection(missingIds: string[], nonSourceIds: string[]): string | undefined {
	const parts: string[] = [];
	if (missingIds.length > 0) parts.push(`missing: ${missingIds.join(", ")}`);
	if (nonSourceIds.length > 0) parts.push(`non-source: ${nonSourceIds.join(", ")}`);
	return parts.length > 0 ? `Unavailable source entries: ${parts.join("; ")}` : undefined;
}

function memoryEvidenceSections(result: Extract<RecallResult, { status: "found" }>): string[] {
	const sections: string[] = [];
	if (result.collision) {
		sections.push(
			`Memory id ${result.memoryId} matched multiple observations/reflections; returning all available evidence from the current branch.`,
		);
	}
	if (result.reflections.length > 0) {
		const lines = result.reflections.map((match) =>
			reflectionLineText(reflectionDetails(match.reflection, match.reflectionRecordIndex, match)),
		);
		sections.push(`Reflections:\n${lines.join("\n")}`);
	}
	if (result.observations.length > 0) {
		const lines = result.observations.map((match) =>
			observationLineText(observationDetails(match.observation, match.status)),
		);
		sections.push(`Observations:\n${lines.join("\n")}`);
	}
	return sections;
}

function renderMemoryText(result: Extract<RecallResult, { status: "found" }>): string {
	const sections = memoryEvidenceSections(result);
	if (result.missingSupportingObservationIds.length > 0) {
		const lines = result.missingSupportingObservationIds.map((id) =>
			unavailableSupportingLineText({ observationId: id }),
		);
		sections.push(`Unavailable supporting observations:\n${lines.join("\n")}`);
	}
	const unavailableSources = unavailableSourceEntriesSection(result.missingSourceEntryIds, result.nonSourceEntryIds);
	if (unavailableSources) sections.push(unavailableSources);
	const sourceText = renderRecallSourceEntries(result.sourceEntries);
	if (sourceText.trim()) sections.push(`Sources:\n${sourceText}`);
	if (sections.length === 0) sections.push(`Memory ${result.memoryId} was found, but no source evidence rendered.`);
	return sections.join("\n\n");
}

function resultDetails(
	result: Extract<RecallResult, { status: "found" }>,
	includeSourceContent = true,
): RecallToolDetails {
	const reflections = result.reflections.map((match) =>
		reflectionDetails(match.reflection, match.reflectionRecordIndex, match),
	);
	const observations = result.observations.map((match) => observationMatchDetails(match, includeSourceContent));
	const directMatches = observations.filter((match) => match.observation.id === result.memoryId);
	const sourceEntries = result.sourceEntries.map((entry) => sourceEntryDetails(entry, includeSourceContent));
	const detailWithoutStatus = {
		memoryId: result.memoryId,
		observationId: result.memoryId,
		collision: result.collision,
		partial: result.partial,
		reflections,
		directObservationMatches: directMatches,
		observations,
		matches: directMatches,
		sourceEntries,
		unavailableSupportingObservations: result.missingSupportingObservationIds.map((observationId) => ({
			observationId,
		})),
		missingSourceEntryIds: result.missingSourceEntryIds,
		nonSourceEntryIds: result.nonSourceEntryIds,
		sourceCharacterCount: renderRecallSourceEntries(result.sourceEntries).length,
	};
	return { status: aggregateStatus(detailWithoutStatus), ...detailWithoutStatus };
}

function renderFoundResult(result: Extract<RecallResult, { status: "found" }>): ReturnType<typeof textResult> {
	const details = resultDetails(result);
	const text = result.kind === "observation" ? renderObservationOnlyTextFromResult(result) : renderMemoryText(result);
	return textResult(text, details);
}

/**
 * The one recall tool. A 12-char id is a memory id (observation or reflection) and returns its
 * evidence as before. An 8-char id is a session entry named by an eviction marker and a 10-char id
 * is a context-guard cut: both return the original text, with lines, grep and offset to read it in
 * parts. A query searches original text on the current session branch. `store` is the guard's
 * store, shared with the request-time hook.
 */
export function createRecallTool(store: Store) {
	return defineTool({
		name: RECALL_TOOL_NAME,
		label: "Recall memory evidence",
		description:
			"Recover evidence by id or search original session text with query. Search takes a literal, case-insensitive phrase and returns up to ten matching entry ids and line numbers. " +
			"A 12-character memory id returns an observation or reflection with its evidence. An 8-character session entry id returns original text. A 10-character text id returns the full output behind a [compressed …] arrival marker or a context-guard cut. " +
			'For 8- and 10-character ids, use lines ("120-200", "120-") or grep to select text. Continue a paged result by repeating the call with its offset.',
		promptSnippet:
			"Use recall with an id to recover exact evidence, or query to find original text on this session branch.",
		promptGuidelines: [
			"Use recall before making an important decision that depends on a compacted observation or reflection whose details are unclear.",
			"Use recall when you need exact wording, rationale, file paths, commands, errors, commits, user constraints, or provenance behind a remembered claim.",
			"Use recall when a broad reflection is relevant but you need its supporting observations or raw sources to continue safely.",
			"Use recall when the user asks why you believe something, what supports a memory, or what was decided earlier.",
			"A [compressed …] or legacy [amnesia …] marker summarizes hidden output; recall its id only when you need exact lines, and prefer grep or lines over the whole text.",
			"If a summary or marker says text is hidden and the user asks about something you don't see, search it with recall (grep) before answering that you don't know.",
			"When you lack an id, use query with a distinctive literal phrase, path, command, or error. Search hits are historical evidence. Check their context before acting.",
		],
		parameters: Type.Object({
			id: Type.Optional(
				Type.String({
					description:
						"An id from memory, a [compressed …] or guard marker, a legacy eviction marker, or a previous recall result. Supply either id or query.",
				}),
			),
			query: Type.Optional(
				Type.String({
					minLength: 1,
					maxLength: MAX_RECALL_QUERY_LENGTH,
					description:
						"A literal, case-insensitive word or phrase to find on the current session branch. Supply either query or id.",
				}),
			),
			lines: Type.Optional(
				Type.String({
					description: 'Line range of an evicted or trimmed text, e.g. "120-200" or "120-". Not used for memory ids.',
				}),
			),
			grep: Type.Optional(
				Type.String({
					description:
						"Regex (case-insensitive) to keep matching lines of an evicted or trimmed text, with context. Not used for memory ids.",
				}),
			),
			offset: Type.Optional(
				Type.Number({ description: "Character offset of the next page, from a previous result's trailer." }),
			),
		}),
		renderCall(args) {
			return new Text(formatRecallCallForTui(args.id, args.query), 0, 0);
		},
		renderResult(result: AgentToolResult<RecallToolDetails | undefined>, options) {
			return new Text(formatRecallRenderedResultForTui(result, options.expanded), 0, 0);
		},
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const { id, query, lines, grep, offset } = params;
			if (query !== undefined) {
				if (id !== undefined) return textResult("recall: pass either id or query");
				if (lines !== undefined || grep !== undefined || offset !== undefined) {
					return textResult("recall: lines, grep and offset require an id");
				}
				return textResult(searchRecallText(query, ctx.sessionManager.getBranch() as Entry[]));
			}
			if (id === undefined) return textResult("recall: pass either id or query");
			const memoryId = normalizeId(id);
			const branchEntries = ctx.sessionManager.getBranch() as Entry[];
			if (!MEMORY_ID_PATTERN.test(memoryId)) {
				return textResult(recallText({ id: memoryId, lines, grep, offset }, branchEntries, store));
			}
			const result = recallMemorySources(branchEntries, memoryId);
			if (result.status === "not_found") {
				const message = `No observation or reflection with id ${memoryId} was found on the current branch.`;
				return textResult(message, emptyDetails("not_found", memoryId, message));
			}
			return renderFoundResult(result);
		},
	});
}

/** A recall tool with a store of its own, for callers that run without the guard. */
export const recallTool = createRecallTool(new Store());

export function registerRecallTool(pi: ExtensionAPI, store?: Store): void {
	pi.registerTool(store ? createRecallTool(store) : recallTool);
}
