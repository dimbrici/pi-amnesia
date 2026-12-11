import { createFauxCore, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";

import { runObserver } from "../src/agents/observer/agent.js";
import { DEFAULTS } from "../src/config.js";
import { registerCompactionHook } from "../src/hooks/compaction-hook.js";
import { AMNESIA_OBSERVATIONS_RECORDED } from "../src/session-ledger/index.js";
import { observation, observationsRecordedEntry, rawMessage, type TestEntry } from "./fixtures/session.js";

function assistant(id: string, text: string): TestEntry {
	return rawMessage(id, text, {
		message: { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" },
	});
}

/** Faux model: first turn records ONE observation about u1, second turn fails (provider overloaded). */
function fauxObserver() {
	const faux = createFauxCore({ provider: "faux", models: [{ id: "m", contextWindow: 200_000, maxTokens: 8_000 }] });
	faux.setResponses([
		fauxAssistantMessage(
			fauxToolCall("record_observations", {
				observations: [
					{
						timestamp: "2026-05-02 10:00",
						content: "user asked to rename the API",
						relevance: "high",
						sourceEntryIds: ["u1"],
					},
				],
			}),
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage("", { stopReason: "error", errorMessage: "529 overloaded" }),
	]);
	return faux;
}

describe("BUG: an observer run that fails mid-chunk is recorded as covering the whole chunk", () => {
	it("runObserver reports the failure instead of returning the partial batch as a complete result", async () => {
		const faux = fauxObserver();
		let threw = false;
		let result: unknown;
		try {
			result = await runObserver({
				model: faux.getModel() as any,
				priorReflections: [],
				priorObservations: [],
				chunk:
					"[Source entry id: u1] rename the API\n[Source entry id: a1] ok\n[Source entry id: u2] KEY FACT: deploy target is eu-west-3",
				allowedSourceEntryIds: ["u1", "a1", "u2"],
				streamSimple: faux.streamSimple as any,
			});
		} catch {
			threw = true;
		}
		expect(faux.state.callCount).toBe(2);
		// Today: no throw, and result is a plain Observation[] identical in shape to a complete run.
		expect(threw || !Array.isArray(result)).toBe(true);
	});

	it("compaction catch-up then appends coverage through u2, which the observer never read", async () => {
		const faux = fauxObserver();
		let entries: TestEntry[] = [
			rawMessage("u0", "start ".repeat(200)),
			assistant("a0", "ok ".repeat(200)),
			observationsRecordedEntry("om-0", {
				observations: [observation("aaaaaaaaaaaa", { sourceEntryIds: ["u0"] })],
				coversUpToId: "a0",
			}),
			rawMessage("u1", "rename the API ".repeat(100)),
			assistant("a1", "ok ".repeat(200)),
			rawMessage("u2", "KEY FACT: deploy target is eu-west-3 ".repeat(50)),
			assistant("a2", "noted ".repeat(200)),
			rawMessage("u3", "next ".repeat(200)),
		];
		let handler: any;
		const pi = {
			on: vi.fn((_n: string, cb: any) => {
				handler = cb;
			}),
			appendEntry: vi.fn((customType: string, data: unknown) => {
				entries = [
					...entries,
					{
						type: "custom",
						id: `app-${entries.length}`,
						parentId: null,
						timestamp: "2026-05-02T10:00:00.000Z",
						customType,
						data,
					},
				];
			}),
		};
		const model = faux.getModel();
		const runtime = {
			config: { ...DEFAULTS },
			compactHookInFlight: false,
			consolidationInFlight: false,
			ensureConfig: vi.fn(),
			resolveModel: vi.fn(async () => ({ ok: true, model })),
		};
		registerCompactionHook(pi as any, runtime as any);
		const ctx = {
			cwd: "/tmp",
			hasUI: false,
			model,
			modelRegistry: { streamSimple: faux.streamSimple },
			ui: { notify: vi.fn() },
			sessionManager: { getBranch: () => entries },
		};
		const result = await handler(
			{ preparation: { firstKeptEntryId: "u3", tokensBefore: 1 }, branchEntries: entries, signal: undefined },
			ctx,
		);

		const appended = pi.appendEntry.mock.calls.filter(([type]) => type === AMNESIA_OBSERVATIONS_RECORDED);
		expect(appended).toHaveLength(1);
		const data = appended[0][1] as { coversUpToId: string; observations: { sourceEntryIds: string[] }[] };
		// The only recorded observation is about u1, from the turn before the failure.
		expect(data.observations.flatMap((o) => o.sourceEntryIds)).toEqual(["u1"]);
		// Consequence of the fix: the hook still sees the gap (a1..a2), so u2 is not cut out of context
		// without memory of it. The cut moves back to the first unobserved entry or is delegated to Pi.
		const keptId = result?.compaction?.firstKeptEntryId;
		if (keptId !== undefined)
			expect(entries.findIndex((e) => e.id === keptId)).toBeLessThanOrEqual(entries.findIndex((e) => e.id === "u2"));
		// Expected: coverage must not claim u2/a2, which no successful observer turn processed.
		expect(["u1", "a1"]).toContain(data.coversUpToId);
	});
});

import { runConsolidationPipeline } from "../src/hooks/consolidation-trigger.js";
import { Runtime } from "../src/runtime.js";

describe("BUG (same root cause, background path): runObserverStage appends coverage for an aborted-by-error chunk", () => {
	it("does not move coverage past entries no successful observer turn processed", async () => {
		const faux = fauxObserver();
		const model = faux.getModel();
		let entries: TestEntry[] = [
			rawMessage("u1", "rename the API ".repeat(500)),
			assistant("a1", "ok ".repeat(500)),
			rawMessage("u2", "KEY FACT: deploy target is eu-west-3 ".repeat(300)),
			assistant("a2", "noted ".repeat(500)),
		];
		const pi = {
			appendEntry: vi.fn((customType: string, data: unknown) => {
				entries = [
					...entries,
					{
						type: "custom",
						id: `app-${entries.length}`,
						parentId: null,
						timestamp: "2026-05-02T10:00:00.000Z",
						customType,
						data,
					},
				];
			}),
		};
		const runtime = new Runtime();
		runtime.configLoaded = true;
		runtime.config = {
			...DEFAULTS,
			observeAfterTokens: 100,
			reflectAfterTokens: 1_000_000,
			showWorkerNotifications: false,
		};
		const ctx = {
			cwd: "/tmp",
			hasUI: false,
			model,
			modelRegistry: {
				streamSimple: faux.streamSimple,
				find: () => undefined,
				getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "test-key" }),
			},
			sessionManager: { getBranch: () => entries },
		};
		await runConsolidationPipeline(pi as any, runtime, ctx as any);
		const appended = pi.appendEntry.mock.calls.filter(([type]) => type === AMNESIA_OBSERVATIONS_RECORDED);
		expect(appended).toHaveLength(1);
		const data = appended[0][1] as { coversUpToId: string };
		expect(["u1", "a1"]).toContain(data.coversUpToId);
	});
});
