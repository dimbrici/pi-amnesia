import { describe, expect, it, vi } from "vitest";
import { selectDropCandidates } from "../src/agents/reflector/pruning.js";
import { DEFAULTS } from "../src/config.js";
import { resolveCompactionCut } from "../src/hooks/compaction-hook.js";
import { registerConsolidationTrigger } from "../src/hooks/consolidation-trigger.js";
import { registerMemoryPressureHook, stripPreCompactionPressureWarnings } from "../src/hooks/memory-pressure-hook.js";
import { Runtime } from "../src/runtime.js";
import {
	AMNESIA_OBSERVATIONS_DROPPED,
	AMNESIA_OBSERVATIONS_RECORDED,
	AMNESIA_REFLECTIONS_RECORDED,
	AMNESIA_REFLECTIONS_SUPERSEDED,
	compactionRangeStartIndex,
	type Entry,
	entryIndexForId,
	foldLedger,
	fullProjection,
	isSourceEntry,
	latestCoverageIndex,
	observedTokensSinceLastCompaction,
	rawTokensAfterIndex,
} from "../src/session-ledger/index.js";

/**
 * Bounded exhaustive state-machine & invariant checks against the real
 * compaction, pressure-warning, ledger-fold, and worker-lifecycle code.
 *
 * Scope & bounds:
 * - Invariant 1: all 4-step branch histories over 6 entry shapes (1,296 branches)
 *   crossed with every candidate cut point, 3 compaction reasons, and 2 budgets.
 * - Invariant 2: all 4-step event sequences over 5 lifecycle transitions (625 runs)
 *   driving the real `registerMemoryPressureHook`.
 * - Invariant 3: exhaustive matrix of observation/reflection/supersession/drop
 *   orderings through `foldLedger`.
 * - Invariant 4: exhaustive interleavings of worker & shutdown events against a
 *   real `Runtime` + `registerConsolidationTrigger`.
 */

type StepKind = "user" | "assistant_tool" | "system_patch" | "pressure" | "observe" | "compact";

function buildBranchFromSteps(steps: readonly StepKind[]): Entry[] {
	const entries: Entry[] = [];
	let seq = 0;
	const nextId = (prefix: string) => `${prefix}${String(++seq).padStart(4, "0")}`;

	for (const step of steps) {
		if (step === "user") {
			entries.push({
				id: nextId("u"),
				type: "message",
				timestamp: "2026-12-17T12:00:00Z",
				message: { role: "user", content: [{ type: "text", text: `User turn ${seq} ${"x".repeat(400)}` }] },
			});
		} else if (step === "assistant_tool") {
			const callId = `call_${seq}`;
			entries.push({
				id: nextId("a"),
				type: "message",
				timestamp: "2026-12-17T12:00:01Z",
				message: {
					role: "assistant",
					content: [{ type: "toolCall", id: callId, name: "bash", arguments: { cmd: "ls" } }],
				},
			});
			entries.push({
				id: nextId("t"),
				type: "message",
				timestamp: "2026-12-17T12:00:02Z",
				message: {
					role: "toolResult",
					toolCallId: callId,
					toolName: "bash",
					content: [{ type: "text", text: `Tool output ${seq} ${"y".repeat(400)}` }],
				},
			});
		} else if (step === "system_patch") {
			entries.push({
				id: nextId("s"),
				type: "message",
				timestamp: "2026-12-17T12:00:03Z",
				message: { role: "system", content: `System section patch ${seq}` },
			});
		} else if (step === "pressure") {
			entries.push({
				id: nextId("p"),
				type: "custom_message",
				customType: "amnesia.compaction.pressure",
				timestamp: "2026-12-17T12:00:04Z",
				content: "Amnesia: compaction is approaching.",
			});
		} else if (step === "observe") {
			const lastSource = [...entries].reverse().find((e) => isSourceEntry(e));
			if (lastSource) {
				entries.push({
					id: nextId("o"),
					type: "custom",
					customType: AMNESIA_OBSERVATIONS_RECORDED,
					timestamp: "2026-12-17T12:00:05Z",
					data: {
						coversUpToId: lastSource.id,
						observations: [
							{
								id: seq.toString(16).padStart(12, "0"),
								timestamp: "2026-12-17 12:00",
								content: `Observed up to ${lastSource.id}`,
								relevance: "medium",
								sourceEntryIds: [lastSource.id],
								tokenCount: 10,
							},
						],
					},
				});
			}
		} else if (step === "compact") {
			const cutTarget = entries.find((e) => e.type === "message" && (e.message as any)?.role === "user");
			if (cutTarget) {
				entries.push({
					id: nextId("c"),
					type: "compaction",
					timestamp: "2026-12-17T12:00:06Z",
					firstKeptEntryId: cutTarget.id,
					summary: "Prior compaction summary",
					details: { type: "amnesia.folded", foldThroughEntryId: cutTarget.id },
				});
			}
		}
	}
	return entries;
}

function* cartesian<T>(alphabet: readonly T[], depth: number): Generator<T[]> {
	if (depth === 0) {
		yield [];
		return;
	}
	for (const head of alphabet) {
		for (const tail of cartesian(alphabet, depth - 1)) {
			yield [head, ...tail];
		}
	}
}

describe("formal state-machine invariants (bounded exhaustive)", () => {
	it("Invariant 1: resolveCompactionCut never discards unobserved source, never orphans toolResult, and always delegates overflow gaps", () => {
		const alphabet: StepKind[] = ["user", "assistant_tool", "system_patch", "pressure", "observe", "compact"];
		const reasons: Array<"threshold" | "manual" | "overflow"> = ["threshold", "manual", "overflow"];
		const budgets = [50, 50_000];
		let transitionsChecked = 0;
		let retainedCutsChecked = 0;
		let delegatesChecked = 0;

		for (const steps of cartesian(alphabet, 4)) {
			const entries = buildBranchFromSteps(steps);
			if (entries.length === 0) continue;

			const covIndex = latestCoverageIndex(entries, AMNESIA_OBSERVATIONS_RECORDED);
			const rangeStart = compactionRangeStartIndex(entries);

			// Check every valid Pi-proposed cut point (non-toolResult, non-compaction message/entry).
			for (let cutIdx = rangeStart; cutIdx < entries.length; cutIdx++) {
				const candidate = entries[cutIdx];
				const role = (candidate.message as { role?: string } | undefined)?.role;
				if (candidate.type === "compaction" || role === "toolResult") continue;

				for (const reason of reasons) {
					for (const maxRetainedTokens of budgets) {
						transitionsChecked++;
						const res = resolveCompactionCut(entries, candidate.id, { maxRetainedTokens, reason });

						// Property 1a: If overflow had an unobserved source entry before Pi's cut, MUST delegate.
						const hasUnobservedBeforeCut = entries
							.slice(rangeStart, cutIdx)
							.some((e, offset) => isSourceEntry(e) && rangeStart + offset > covIndex);
						if (reason === "overflow" && hasUnobservedBeforeCut) {
							expect(res.kind, `overflow must delegate on steps=${steps.join(",")}`).toBe("delegate");
						}

						if (res.kind !== "cut") {
							delegatesChecked++;
							continue;
						}
						if (res.gap) retainedCutsChecked++;

						const finalCutIdx = entryIndexForId(entries, res.cut.firstKeptEntryId);
						const foldIdx = entryIndexForId(entries, res.cut.foldThroughEntryId);
						expect(finalCutIdx).toBeGreaterThanOrEqual(0);
						expect(foldIdx).toBeGreaterThanOrEqual(0);

						// Property 1b: No unobserved source entry may sit before the final retention boundary,
						// and foldThroughEntryId must reach at least every discarded source entry.
						for (let i = rangeStart; i < finalCutIdx; i++) {
							if (isSourceEntry(entries[i])) {
								expect(
									i <= covIndex,
									`unobserved source discarded at index ${i} (cov=${covIndex}, cut=${finalCutIdx}, steps=${steps.join(",")})`,
								).toBe(true);
								expect(
									foldIdx >= i,
									`fold boundary ${foldIdx} missed discarded source at ${i} (steps=${steps.join(",")})`,
								).toBe(true);
							}
						}

						// Property 1c: The final cut point must never be an orphaned toolResult.
						const finalRole = (entries[finalCutIdx].message as { role?: string } | undefined)?.role;
						expect(finalRole).not.toBe("toolResult");
					}
				}
			}
		}

		expect(transitionsChecked).toBeGreaterThan(5_000);
		expect(retainedCutsChecked).toBeGreaterThan(20);
		expect(delegatesChecked).toBeGreaterThan(100);
	});

	it("Invariant 2: pressure warning never duplicates within an active compaction window and never perturbs source token counts", () => {
		type WarningStep = "grow" | "check" | "compact_retain" | "compact_fresh" | "tree_reset";
		const alphabet: WarningStep[] = ["grow", "check", "compact_retain", "compact_fresh", "tree_reset"];
		const WARNING = "amnesia.compaction.pressure";
		let runs = 0;
		let warningsEmitted = 0;

		for (const steps of cartesian(alphabet, 4)) {
			runs++;
			let entries: Entry[] = [];
			let seq = 0;
			let beforeStartHandler: ((event: unknown, ctx: any) => any) | undefined;

			const pi = {
				on: (name: string, fn: any) => {
					if (name === "before_agent_start") beforeStartHandler = fn;
				},
				getActiveTools: () => ["working_context"],
			};
			const runtime = new Runtime();
			runtime.configLoaded = true;
			runtime.config = {
				...DEFAULTS,
				compactAfterTokens: 200,
				memoryPressureRatio: 0.5,
				piAutoCompactionEnabled: true,
			};
			registerMemoryPressureHook(pi as any, runtime);

			const ctx = {
				cwd: process.cwd(),
				model: { contextWindow: 128_000 },
				sessionManager: { getBranch: () => entries },
			};

			for (const step of steps) {
				if (step === "grow") {
					const userId = `u${++seq}`;
					entries.push({
						id: userId,
						type: "message",
						message: { role: "user", content: [{ type: "text", text: "w".repeat(500) }] },
					});
					entries.push({
						id: `o${++seq}`,
						type: "custom",
						customType: AMNESIA_OBSERVATIONS_RECORDED,
						data: {
							coversUpToId: userId,
							observations: [
								{
									id: seq.toString(16).padStart(12, "0"),
									timestamp: "2026-12-17 12:00",
									content: "Observed turn",
									relevance: "medium",
									sourceEntryIds: [userId],
									tokenCount: 10,
								},
							],
						},
					});
				} else if (step === "check") {
					const rawBefore = rawTokensAfterIndex(entries, -1);
					const obsBefore = observedTokensSinceLastCompaction(entries);
					const out = beforeStartHandler?.({}, ctx);
					if (out?.message) {
						warningsEmitted++;
						entries.push({
							id: `w${++seq}`,
							type: "custom_message",
							customType: out.message.customType,
							content: out.message.content,
						});
					}
					// Property 2b: Emitting a warning must never change raw or observed source token counts.
					expect(rawTokensAfterIndex(entries, -1)).toBe(rawBefore);
					expect(observedTokensSinceLastCompaction(entries)).toBe(obsBefore);
				} else if (step === "compact_retain") {
					// Compaction retains an earlier entry (possibly retaining an earlier warning!).
					const keep = entries.find((e) => e.type === "message" || e.customType === WARNING);
					if (keep) {
						entries.push({
							id: `c${++seq}`,
							type: "compaction",
							firstKeptEntryId: keep.id,
							summary: "retained cut",
							details: { type: "amnesia.folded", foldThroughEntryId: keep.id },
						});
					}
				} else if (step === "compact_fresh") {
					const freshId = `u${++seq}`;
					entries.push({
						id: freshId,
						type: "message",
						message: { role: "user", content: [{ type: "text", text: "short" }] },
					});
					entries.push({
						id: `c${++seq}`,
						type: "compaction",
						firstKeptEntryId: freshId,
						summary: "fresh cut",
						details: { type: "amnesia.folded", foldThroughEntryId: freshId },
					});
				} else if (step === "tree_reset") {
					entries = [];
				}

				// Property 2a: At most ONE warning emitted after the latest compaction cut, and at most ONE
				// warning remains visible in outgoing context once pre-compaction warnings are stripped.
				let latestCutIdx = -1;
				for (let i = entries.length - 1; i >= 0; i--) {
					if (entries[i].type === "compaction") {
						latestCutIdx = i;
						break;
					}
				}
				const postCutWarnings = entries
					.slice(latestCutIdx + 1)
					.filter((e) => e.type === "custom_message" && e.customType === WARNING).length;
				expect(postCutWarnings, `duplicate post-cut warning on steps=${steps.join(",")}`).toBeLessThanOrEqual(1);

				const activeWindow = entries.slice(compactionRangeStartIndex(entries));
				const projected = activeWindow.map((e) =>
					e.type === "custom_message" ? { role: "custom", customType: e.customType } : { role: "user" },
				);
				const visibleWarnings = stripPreCompactionPressureWarnings(projected, entries).filter(
					(m) => m.role === "custom" && m.customType === WARNING,
				).length;
				expect(visibleWarnings, `lingering pre-cut warning on steps=${steps.join(",")}`).toBe(postCutWarnings);
			}
		}

		expect(runs).toBe(625);
		expect(warningsEmitted).toBeGreaterThan(50);
	});

	it("Invariant 3: foldLedger only drops observations covered by an active (non-superseded) reflection visible through coversUpToId", () => {
		const obs1Id = "aaaaaaaaaaaa";
		const obs2Id = "bbbbbbbbbbbb";
		const ref1Id = "111111111111";
		const ref2Id = "222222222222";

		let casesChecked = 0;
		let dropsApplied = 0;
		let dropsBlocked = 0;
		for (const ref1Covers of [[obs1Id], [obs1Id, obs2Id]]) {
			for (const supersedeRef1 of [false, true]) {
				for (const ref2CoversObs1 of [false, true]) {
					for (const dropCoversBeforeRef1 of [false, true]) {
						for (const dropTargets of [[obs1Id], [obs2Id], [obs1Id, obs2Id]]) {
							casesChecked++;
							const entries: Entry[] = [
								{
									id: "src1",
									type: "message",
									message: { role: "user", content: [{ type: "text", text: "turn 1" }] },
								},
								{
									id: "obsE1",
									type: "custom",
									customType: AMNESIA_OBSERVATIONS_RECORDED,
									data: {
										coversUpToId: "src1",
										observations: [
											{
												id: obs1Id,
												timestamp: "2026-12-17 12:00",
												content: "Fact 1",
												relevance: "high",
												sourceEntryIds: ["src1"],
												tokenCount: 10,
											},
											{
												id: obs2Id,
												timestamp: "2026-12-17 12:01",
												content: "Fact 2",
												relevance: "medium",
												sourceEntryIds: ["src1"],
												tokenCount: 10,
											},
										],
									},
								},
								{
									id: "refE1",
									type: "custom",
									customType: AMNESIA_REFLECTIONS_RECORDED,
									data: {
										coversUpToId: "obsE1",
										reflections: [
											{ id: ref1Id, content: "Reflection 1", supportingObservationIds: ref1Covers, tokenCount: 12 },
										],
									},
								},
							];

							if (supersedeRef1) {
								entries.push({
									id: "refE2",
									type: "custom",
									customType: AMNESIA_REFLECTIONS_RECORDED,
									data: {
										coversUpToId: "obsE1",
										reflections: [
											{
												id: ref2Id,
												content: "Reflection 2",
												supportingObservationIds: ref2CoversObs1 ? [obs1Id] : [obs2Id],
												tokenCount: 12,
											},
										],
									},
								});
								entries.push({
									id: "supE1",
									type: "custom",
									customType: AMNESIA_REFLECTIONS_SUPERSEDED,
									data: {
										coversUpToId: "obsE1",
										supersessions: [{ supersededId: ref1Id, replacedById: ref2Id, reason: "updated" }],
									},
								});
							}

							const coversUpToId = dropCoversBeforeRef1 ? "src1" : "obsE1";
							const tipLedger = foldLedger(entries);
							const projection = fullProjection(entries, coversUpToId);
							const activeRefSet = new Set(tipLedger.activeReflections);
							const eligibleReflections = projection.reflections.filter((r) => activeRefSet.has(r));
							const eligibleObservations = projection.observations.filter(
								(o) => !tipLedger.droppedObservationIds.has(o.id),
							);
							const selectedDrops = selectDropCandidates(
								dropTargets,
								eligibleObservations,
								dropTargets.length,
								eligibleReflections,
							);
							if (selectedDrops.length > 0) {
								entries.push({
									id: "dropE1",
									type: "custom",
									customType: AMNESIA_OBSERVATIONS_DROPPED,
									data: { coversUpToId, observationIds: selectedDrops },
								});
							}

							const folded = foldLedger(entries);
							const activeRefSupporting = new Set(
								folded.activeReflections.flatMap((r) => r.supportingObservationIds ?? []),
							);
							dropsApplied += folded.droppedObservationIds.size;
							if (folded.droppedObservationIds.size < dropTargets.length) dropsBlocked++;

							for (const droppedId of folded.droppedObservationIds) {
								// Every dropped observation MUST be supported by a reflection that is STILL active at branch tip.
								expect(
									activeRefSupporting.has(droppedId),
									`obs ${droppedId} dropped without active covering reflection (supersede=${supersedeRef1}, ref2Covers=${ref2CoversObs1})`,
								).toBe(true);
								// And if coversUpToId was before obsE1 (obs not covered by drop range), it must NOT be dropped.
								expect(dropCoversBeforeRef1).toBe(false);
							}
						}
					}
				}
			}
		}

		expect(casesChecked).toBe(48);
		expect(dropsApplied).toBeGreaterThan(10);
		expect(dropsBlocked).toBeGreaterThan(10);
	});

	it("Invariant 4: worker lifecycle interleavings never leave consolidationInFlight stuck and never append after session_shutdown", async () => {
		type LifecycleEvent = "agent_start" | "turn_end" | "agent_settled" | "session_compact" | "session_shutdown";
		const alphabet: LifecycleEvent[] = [
			"agent_start",
			"turn_end",
			"agent_settled",
			"session_compact",
			"session_shutdown",
		];
		let sequencesChecked = 0;

		for (const seq of cartesian(alphabet, 3)) {
			sequencesChecked++;
			const handlers = new Map<string, Array<(event: any, ctx: any) => void>>();
			let shutdownFired = false;
			let appendedAfterShutdown = 0;

			const pi = {
				on: (name: string, fn: (event: any, ctx: any) => void) => {
					const list = handlers.get(name) ?? [];
					list.push(fn);
					handlers.set(name, list);
				},
				appendEntry: vi.fn(() => {
					if (shutdownFired) appendedAfterShutdown++;
				}),
			};

			const runtime = new Runtime();
			runtime.configLoaded = true;
			runtime.config = { ...DEFAULTS, observeAfterTokens: 10, reflectAfterTokens: 0 };
			registerConsolidationTrigger(pi as any, runtime);

			const entries: Entry[] = [
				{
					id: "u1",
					type: "message",
					message: { role: "user", content: [{ type: "text", text: "x".repeat(200) }] },
				},
				{ id: "c1", type: "compaction", firstKeptEntryId: "u1", summary: "s", details: { type: "amnesia.folded" } },
			];

			const ctx = {
				cwd: process.cwd(),
				hasUI: false,
				isIdle: () => true,
				model: undefined,
				modelRegistry: { getApiKeyAndHeaders: async () => ({ ok: false }) },
				sessionManager: { getBranch: () => entries },
			};

			for (const ev of seq) {
				if (ev === "session_shutdown") shutdownFired = true;
				const payload =
					ev === "session_compact" ? { compactionEntry: entries[1], fromExtension: true, willRetry: false } : {};
				for (const fn of handlers.get(ev) ?? []) {
					fn(payload, ctx);
				}
				await Promise.resolve();
			}

			if (runtime.consolidationPromise) await runtime.consolidationPromise;
			await new Promise((r) => setTimeout(r, 5));
			expect(runtime.consolidationInFlight, `stuck inFlight on seq=${seq.join(",")}`).toBe(false);
			expect(appendedAfterShutdown, `appended after shutdown on seq=${seq.join(",")}`).toBe(0);
		}

		expect(sequencesChecked).toBe(125);
	});
});
