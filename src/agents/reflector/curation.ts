import type { Reflection, ReflectionSupersession } from "../../session-ledger/index.js";
import { estimateStringTokens } from "../../tokens.js";
import {
	allocateLineId,
	applyWorkingContextEdits,
	BLOCK_LIMITS_TOKENS,
	type BlockName,
	blockTokenCount,
	CURATOR_MANAGED_BLOCKS,
	type FoldedWorkingContext,
	formatWorkingContextForPrompt,
	isBlockName,
	isCuratorManagedBlock,
	normalizeWorkingContextContent,
	type WorkingContextEdit,
	type WorkingContextLine,
} from "../../working-context/index.js";

export type ManagedBlockName = (typeof CURATOR_MANAGED_BLOCKS)[number];

export function isManagedBlockName(value: unknown): value is ManagedBlockName {
	return isBlockName(value) && isCuratorManagedBlock(value);
}

export type ReflectionPinRequest = {
	reflectionId: string;
	block: ManagedBlockName;
};

/**
 * Working-context pinning guidance appended to the reflector when working context
 * is included in the pass (project, user, and task blocks; never model-only notes).
 */
export const REFLECTOR_CURATION_SYSTEM = `

Working-context pins (inside record_reflections):
- Three small system-prompt blocks stay pinned across turns and compactions: project, user, and task (notes is reserved for the main model).
- Set pin ("project", "user", or "task") on high-value reflections you record when they should stay visible in the system prompt — especially active decisions, user preferences, corrections, and facts with [recalls: N]. Never pin one-turn conversational instructions (such as "acknowledge only" or "wait before writing") as durable rules.
- Use pinReflections to promote an existing active reflection id from CURRENT REFLECTIONS, and unpinReflectionIds to unpin a completed or no-longer-needed pin.
- Pinned lines render the live reflection text directly: superseded or retracted reflections are automatically unpinned, and replacement reflections inherit the pin unless unpinned. Lines marked [model] are owned by the main model and never modified.
- Pin selectively; per-block token budgets are enforced automatically.`;

export function formatWorkingContextSection(
	workingContext: FoldedWorkingContext,
	limits: Readonly<Record<BlockName, number>> = BLOCK_LIMITS_TOKENS,
	activeReflectionIds?: ReadonlySet<string>,
): string {
	return formatWorkingContextForPrompt(workingContext, {
		limits,
		blocks: CURATOR_MANAGED_BLOCKS,
		activeReflectionIds,
	});
}

function normalizeComparable(text: string): string {
	return text.trim().replace(/\s+/g, " ").toLowerCase();
}

function collectDesiredPins(options: {
	requestedPins: readonly ReflectionPinRequest[];
	unpinReflectionIds: ReadonlySet<string>;
	activeReflectionsById: ReadonlyMap<string, Reflection>;
}): Map<string, ManagedBlockName> {
	const desired = new Map<string, ManagedBlockName>();
	for (const req of options.requestedPins) {
		const id = req.reflectionId.trim();
		if (!isManagedBlockName(req.block)) continue;
		if (!options.activeReflectionsById.has(id) || options.unpinReflectionIds.has(id)) continue;
		desired.set(id, req.block);
	}
	return desired;
}

function collectRetirementsAndFollowUps(options: {
	workingContext: FoldedWorkingContext;
	activeReflectionsById: ReadonlyMap<string, Reflection>;
	replacedByMap: ReadonlyMap<string, string>;
	desiredPins: Map<string, ManagedBlockName>;
	unpinReflectionIds: ReadonlySet<string>;
	timestamp: string;
}): WorkingContextEdit[] {
	const { workingContext, activeReflectionsById, replacedByMap, desiredPins, unpinReflectionIds, timestamp } = options;
	const retirements: WorkingContextEdit[] = [];

	for (const block of CURATOR_MANAGED_BLOCKS) {
		for (const line of workingContext.blocks[block]) {
			if (line.author !== "curator" || workingContext.modelOwnedLineIds.has(line.lineId)) continue;
			const refId = line.sourceReflectionId;
			if (!refId) continue;

			const isInactive = !activeReflectionsById.has(refId);
			const isUnpinned = unpinReflectionIds.has(refId);
			const movedBlock = desiredPins.get(refId);
			const isMoved = movedBlock !== undefined && movedBlock !== block;
			if (!isInactive && !isUnpinned && !isMoved) continue;

			retirements.push({
				kind: "retire",
				block,
				lineId: line.lineId,
				timestamp,
				reason: isUnpinned
					? "unpinned by reflector"
					: isMoved
						? `moved pin to ${movedBlock}`
						: "source reflection superseded or retracted",
			});

			if (isInactive && !isUnpinned) {
				const replacementId = replacedByMap.get(refId);
				if (
					replacementId &&
					activeReflectionsById.has(replacementId) &&
					!unpinReflectionIds.has(replacementId) &&
					!desiredPins.has(replacementId)
				) {
					desiredPins.set(replacementId, block);
				}
			}
		}
	}
	return retirements;
}

function pickEvictionCandidate(
	lines: readonly WorkingContextLine[],
	modelOwnedLineIds: ReadonlySet<string>,
	protectedLineIds: ReadonlySet<string>,
	recallCounts?: ReadonlyMap<string, number>,
): WorkingContextLine | undefined {
	let best: WorkingContextLine | undefined;
	let bestRecalls = Number.POSITIVE_INFINITY;
	for (const line of lines) {
		if (line.author !== "curator" || modelOwnedLineIds.has(line.lineId) || protectedLineIds.has(line.lineId)) {
			continue;
		}
		const recalls = line.sourceReflectionId ? (recallCounts?.get(line.sourceReflectionId) ?? 0) : 0;
		if (recalls < bestRecalls) {
			bestRecalls = recalls;
			best = line;
		}
	}
	return best;
}

function hasExistingPin(lines: readonly WorkingContextLine[], reflectionId: string, content: string): boolean {
	const comparable = normalizeComparable(content);
	return lines.some(
		(line) => line.sourceReflectionId === reflectionId || normalizeComparable(line.content) === comparable,
	);
}

function freeBudgetForLine(options: {
	state: FoldedWorkingContext;
	block: ManagedBlockName;
	neededTokens: number;
	limit: number;
	protectedLineIds: ReadonlySet<string>;
	recallCounts?: ReadonlyMap<string, number>;
	timestamp: string;
	limits: Readonly<Record<BlockName, number>>;
}): { state: FoldedWorkingContext; evictions: WorkingContextEdit[]; fits: boolean } {
	let state = options.state;
	const evictions: WorkingContextEdit[] = [];

	while (blockTokenCount(state.blocks[options.block]) + options.neededTokens > options.limit) {
		const victim = pickEvictionCandidate(
			state.blocks[options.block],
			state.modelOwnedLineIds,
			options.protectedLineIds,
			options.recallCounts,
		);
		if (!victim) return { state, evictions, fits: false };
		const retireEdit: WorkingContextEdit = {
			kind: "retire",
			block: options.block,
			lineId: victim.lineId,
			timestamp: options.timestamp,
			reason: "evicted for pin budget",
		};
		const outcome = applyWorkingContextEdits({
			state,
			edits: [retireEdit],
			author: "curator",
			limits: options.limits,
		});
		if (outcome.accepted.length === 0) return { state, evictions, fits: false };
		state = outcome.state;
		evictions.push(retireEdit);
	}

	return { state, evictions, fits: true };
}

/**
 * Compile reflection pin/unpin requests and supersession transitions into
 * deterministic, budget-checked `amnesia.working_context.updated` edits.
 *
 * Pinned lines store `sourceReflectionId` and render live reflection text via
 * `renderWorkingContextSections`, so active reflections stay the single source
 * of truth with zero paraphrase drift.
 */
export function compileReflectionPinEdits(options: {
	workingContext: FoldedWorkingContext;
	activeReflectionsById: ReadonlyMap<string, Reflection>;
	supersessions: readonly ReflectionSupersession[];
	requestedPins: readonly ReflectionPinRequest[];
	unpinReflectionIds: ReadonlySet<string>;
	recallCounts?: ReadonlyMap<string, number>;
	limits?: Readonly<Record<BlockName, number>>;
	timestamp: string;
}): WorkingContextEdit[] {
	const {
		workingContext,
		activeReflectionsById,
		supersessions,
		requestedPins,
		unpinReflectionIds,
		recallCounts,
		timestamp,
	} = options;
	const limits = options.limits ?? BLOCK_LIMITS_TOKENS;
	const replacedByMap = new Map<string, string>();
	for (const sup of supersessions) {
		if (sup.replacedById) replacedByMap.set(sup.supersededId, sup.replacedById);
	}

	const desiredPins = collectDesiredPins({ requestedPins, unpinReflectionIds, activeReflectionsById });
	const retirements = collectRetirementsAndFollowUps({
		workingContext,
		activeReflectionsById,
		replacedByMap,
		desiredPins,
		unpinReflectionIds,
		timestamp,
	});

	const retiredOutcome = applyWorkingContextEdits({
		state: workingContext,
		edits: retirements,
		author: "curator",
		limits,
	});
	let currentState = retiredOutcome.state;
	const acceptedEdits: WorkingContextEdit[] = [...retiredOutcome.accepted];

	const knownIds: Record<ManagedBlockName, Set<string>> = {
		project: new Set(currentState.blocks.project.map((line) => line.lineId)),
		user: new Set(currentState.blocks.user.map((line) => line.lineId)),
		task: new Set(currentState.blocks.task.map((line) => line.lineId)),
	};
	const protectedLineIds = new Set<string>();

	for (const [reflectionId, block] of desiredPins) {
		const reflection = activeReflectionsById.get(reflectionId);
		if (!reflection) continue;
		const content = normalizeWorkingContextContent(reflection.content);
		if (!content) continue;
		if (hasExistingPin(currentState.blocks[block], reflectionId, content)) continue;
		if (currentState.modelRejectedContents.has(normalizeComparable(content))) continue;

		const lineId = allocateLineId(block, content, knownIds[block]);
		const neededTokens = estimateStringTokens(`[${lineId}] ${content}`);
		const freed = freeBudgetForLine({
			state: currentState,
			block,
			neededTokens,
			limit: limits[block],
			protectedLineIds,
			recallCounts,
			timestamp,
			limits,
		});
		if (!freed.fits) continue;

		const addEdit: WorkingContextEdit = {
			kind: "add",
			block,
			lineId,
			content,
			timestamp,
			sourceReflectionId: reflectionId,
		};
		const addOutcome = applyWorkingContextEdits({
			state: freed.state,
			edits: [addEdit],
			author: "curator",
			limits,
		});
		if (addOutcome.accepted.length === 0) continue;

		acceptedEdits.push(...freed.evictions, ...addOutcome.accepted);
		currentState = addOutcome.state;
		knownIds[block].add(lineId);
		protectedLineIds.add(lineId);
	}

	return acceptedEdits;
}
