import type { AgentTool } from "@earendil-works/pi-agent-core";
import { type Static, Type } from "typebox";
import { hashId } from "../../ids.js";
import { nowTimestamp, truncateRecordContent } from "../../serialize.js";
import { isObservationTag, type Observation, type ObservationTag, type Relevance } from "../../session-ledger/index.js";
import { observationLineTokenCount } from "../../tokens.js";
import {
	joinOrEmpty,
	normalizeAllowedIds,
	pluralize,
	runWorkerLoop,
	type WorkerRunBaseArgs,
	WorkerStreamError,
	type WorkerStreamFailure,
} from "../worker-loop.js";
import { OBSERVER_SYSTEM } from "./prompts.js";

interface RunObserverArgs extends WorkerRunBaseArgs {
	priorReflections: string[];
	priorObservations: string[];
	chunk: string;
	allowedSourceEntryIds: string[];
}

const RelevanceSchema = Type.Union([
	Type.Literal("low"),
	Type.Literal("medium"),
	Type.Literal("high"),
	Type.Literal("critical"),
]);

export const OBSERVATION_TIMESTAMP_PATTERN = "^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}$";

const RecordObservationsSchema = Type.Object({
	observations: Type.Array(
		Type.Object({
			timestamp: Type.String({
				pattern: OBSERVATION_TIMESTAMP_PATTERN,
				description: "Observation time in local 'YYYY-MM-DD HH:MM' format.",
			}),
			content: Type.String({
				minLength: 1,
				description: "Single-line plain prose. No markdown, no tags, no embedded timestamp.",
			}),
			relevance: RelevanceSchema,
			sourceEntryIds: Type.Array(Type.String({ minLength: 1 }), {
				minItems: 1,
				description:
					"Exact source entry ids from the chunk that directly support this observation. " +
					"Use only ids shown in '[Source entry id: ...]' labels; never invent ids.",
			}),
			tags: Type.Optional(
				Type.Array(Type.Literal("correction"), {
					description:
						'Optional tags. Set ["correction"] when the user or a tool result corrects, reverses, or supersedes an earlier fact, decision, or status.',
				}),
			),
		}),
		{ description: "Batch of new observations. May be empty only if the tool is not called at all." },
	),
});

type RecordObservationsArgs = Static<typeof RecordObservationsSchema>;

/**
 * Thrown when the agent loop ends with an API/stream failure (`stopReason`
 * `"error"`/`"aborted"`) without recording anything. agent-core returns such
 * runs normally, so without this the caller cannot tell a hard failure from a
 * deliberate empty result (#32).
 */
export class ObserverStreamError extends WorkerStreamError {
	/**
	 * Set when the run recorded some observations before it failed or ran out of
	 * turns. `coversUpToId` is the last source entry (in chunk order) that a
	 * recorded observation cites: the only point up to which the partial batch
	 * may claim coverage. Entries after it were not processed and must be read
	 * again.
	 */
	readonly partial?: { observations: Observation[]; coversUpToId: string };
	constructor(
		stopReason: string,
		errorMessage?: string,
		partial?: { observations: Observation[]; coversUpToId: string },
	) {
		super("observer", stopReason, errorMessage);
		this.name = "ObserverStreamError";
		this.partial = partial;
	}
}

export const normalizeSourceEntryIds = normalizeAllowedIds;

function formatObserverAck(counts: { added: number; duplicates: number; rejected: number; total: number }): string {
	const { added, duplicates, rejected, total } = counts;
	const duplicatesPart = duplicates > 0 ? `(${duplicates} ${pluralize(duplicates, "duplicate")} skipped).` : ".";
	const rejectedPart =
		rejected > 0
			? ` ${rejected} ${pluralize(rejected, "observation")} rejected for missing or invalid sourceEntryIds.`
			: "";
	return (
		`Recorded ${added} new ${pluralize(added, "observation")} ` +
		duplicatesPart +
		rejectedPart +
		` Total so far this run: ${total}. ` +
		`Continue if the chunk still has uncovered content; otherwise stop calling the tool and emit a short plain-text confirmation.`
	);
}

function dedupeObservationTags(tags: readonly string[] | undefined): ObservationTag[] {
	if (!tags) return [];
	const valid = tags.filter(isObservationTag);
	return Array.from(new Set(valid));
}

function recordObserverBatch(
	params: RecordObservationsArgs,
	allowedSourceEntryIds: readonly string[],
	accumulated: Map<string, Observation>,
): { added: number; duplicates: number; rejected: number } {
	let added = 0;
	let duplicates = 0;
	let rejected = 0;
	for (const obs of params.observations) {
		const sourceEntryIds = normalizeSourceEntryIds(obs.sourceEntryIds, allowedSourceEntryIds);
		if (!sourceEntryIds) {
			rejected++;
			continue;
		}
		const content = truncateRecordContent(obs.content);
		const id = hashId(content);
		if (accumulated.has(id)) {
			duplicates++;
			continue;
		}
		const tags = dedupeObservationTags(obs.tags);
		accumulated.set(id, {
			id,
			content,
			timestamp: obs.timestamp,
			relevance: obs.relevance as Relevance,
			sourceEntryIds,
			tokenCount: observationLineTokenCount({ id, timestamp: obs.timestamp, relevance: obs.relevance, content }),
			...(tags.length > 0 ? { tags } : {}),
		});
		added++;
	}
	return { added, duplicates, rejected };
}

function buildRecordObservationsTool(
	allowedSourceEntryIds: readonly string[],
	accumulated: Map<string, Observation>,
): AgentTool<typeof RecordObservationsSchema> {
	return {
		name: "record_observations",
		label: "Record observations",
		description:
			"Record a batch of new observations distilled from the conversation chunk. " +
			"Call this multiple times as you work through the chunk. Stop calling when coverage is complete, " +
			"then emit a short plain-text confirmation to end the run.",
		parameters: RecordObservationsSchema,
		execute: async (_id, params: RecordObservationsArgs) => {
			const counts = recordObserverBatch(params, allowedSourceEntryIds, accumulated);
			const total = accumulated.size;
			return {
				content: [{ type: "text", text: formatObserverAck({ ...counts, total }) }],
				details: { ...counts, total },
			};
		},
	};
}

function buildObserverUserPrompt(options: {
	priorReflections: string[];
	priorObservations: string[];
	conversation: string;
	now: string;
}): string {
	// The timestamp changes every run, so it sits after the reflections and observations to keep them
	// in a stable prefix the provider can serve from its prompt cache.
	return `CURRENT REFLECTIONS:
${joinOrEmpty(options.priorReflections)}

CURRENT OBSERVATIONS:
${joinOrEmpty(options.priorObservations)}

Current local time: ${options.now}

Compress the following new conversation chunk into observations by calling record_observations one or more times. Do not restate facts already present in current reflections or current observations. Prefer inline conversation timestamps when assigning times; fall back to the current local time above only if no message timestamp applies. Stop calling the tool and reply with a short plain-text confirmation once the chunk is fully covered.

NEW CONVERSATION CHUNK:
${options.conversation}`;
}

function findPartialCoverageId(
	observations: readonly Observation[],
	allowedSourceEntryIds: readonly string[],
): string | undefined {
	const order = new Map(allowedSourceEntryIds.map((id, index) => [id, index]));
	let coversUpToId: string | undefined;
	let coversIndex = -1;
	for (const observation of observations) {
		for (const id of observation.sourceEntryIds) {
			const index = order.get(id);
			if (index !== undefined && index > coversIndex) {
				coversIndex = index;
				coversUpToId = id;
			}
		}
	}
	return coversUpToId;
}

function buildIncompleteObserverError(options: {
	observations: Observation[];
	allowedSourceEntryIds: readonly string[];
	streamError?: WorkerStreamFailure;
	truncatedByTurnLimit: boolean;
}): ObserverStreamError {
	const { observations, allowedSourceEntryIds, streamError, truncatedByTurnLimit } = options;
	// A partial run must not look like a complete one: callers append a
	// coverage marker for the whole chunk on success, which would claim
	// entries no observer turn processed.
	const coversUpToId = findPartialCoverageId(observations, allowedSourceEntryIds);
	const partial = coversUpToId ? { observations, coversUpToId } : undefined;
	const fallbackMessage = truncatedByTurnLimit ? "observer hit the turn limit before covering the chunk" : undefined;
	return new ObserverStreamError(
		streamError?.stopReason ?? "max_turns",
		streamError?.errorMessage ?? fallbackMessage,
		partial,
	);
}

export async function runObserver(args: RunObserverArgs): Promise<Observation[] | undefined> {
	const conversation = args.chunk.trim();
	if (!conversation) return undefined;

	const accumulated = new Map<string, Observation>();
	const { streamError, truncatedByTurnLimit } = await runWorkerLoop({
		agentName: "observer",
		systemPrompt: OBSERVER_SYSTEM,
		userText: buildObserverUserPrompt({
			priorReflections: args.priorReflections,
			priorObservations: args.priorObservations,
			conversation,
			now: nowTimestamp(),
		}),
		tool: buildRecordObservationsTool(args.allowedSourceEntryIds, accumulated) as AgentTool<any>,
		args,
	});

	if (accumulated.size === 0) {
		if (streamError) throw new ObserverStreamError(streamError.stopReason, streamError.errorMessage);
		return undefined;
	}
	const observations = Array.from(accumulated.values());
	if (streamError || truncatedByTurnLimit) {
		throw buildIncompleteObserverError({
			observations,
			allowedSourceEntryIds: args.allowedSourceEntryIds,
			streamError,
			truncatedByTurnLimit,
		});
	}
	return observations;
}
