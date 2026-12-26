import { describe, expect, it, vi } from "vitest";
import {
	assertCompactionCutValidity,
	buildAmnesiaWorkerConfig,
	disposeSessionSafely,
	instrumentRuntime,
	normalizePath,
	safeError,
	stageOf,
	stripTsComments,
	summarizeRequestUsage,
} from "../scripts/eval/_harness.mjs";

describe("shared eval harness helpers", () => {
	it("redacts bearer tokens and key/secret fields in errors", () => {
		expect(safeError(new Error("401 Bearer secret-token-123 apiKey=sk-abc"))).toBe(
			"401 Bearer [redacted] api[redacted]",
		);
	});

	it("classifies observer, reflector, curator, foreground, and plain-summarizer stages", () => {
		expect(stageOf({ tools: [{ name: "record_observations" }] })).toBe("observer");
		expect(stageOf({ tools: [{ name: "record_reflections" }] })).toBe("reflector");
		expect(stageOf({ messages: [{ role: "system", toolsAdded: [{ name: "edit_working_context" }] }] })).toBe("curator");
		expect(stageOf({ tools: [{ name: "write_file" }] })).toBe("foreground");
		expect(stageOf({ tools: [] })).toBe("plain-summarizer");
	});

	it("marks request rows settled on synchronous stream throws so drain never hangs", () => {
		const runtime = {
			stream() {
				throw new Error("sync boom Bearer tok123");
			},
			streamSimple() {
				return { result: async () => ({ usage: {}, stopReason: "stop" }) };
			},
		};
		const requests: Array<{ settled: boolean; error?: string }> = [];
		instrumentRuntime(runtime, requests, () => "step-1");
		expect(() => runtime.stream({}, { tools: [] }, {})).toThrow("sync boom");
		expect(requests).toHaveLength(1);
		expect(requests[0].settled).toBe(true);
		expect(requests[0].error).toContain("Bearer [redacted]");
	});

	it("always disposes session and settles credentials even when drain times out", async () => {
		const unsub = vi.fn();
		const session = { dispose: vi.fn() };
		const runtime = { settleCredentialWrites: vi.fn(async () => {}) };
		await expect(
			disposeSessionSafely({
				unsub,
				requests: [{ settled: false }],
				session,
				runtime,
				drainOptions: { timeoutMs: 20, quietTicks: 1, tickMs: 5 },
			}),
		).rejects.toThrow("workers did not settle");
		expect(unsub).toHaveBeenCalledTimes(1);
		expect(session.dispose).toHaveBeenCalledTimes(1);
		expect(runtime.settleCredentialWrites).toHaveBeenCalledTimes(1);
	});

	it("enforces compaction count, raw retention, and amnesia ownership on non-plain arms", () => {
		expect(() =>
			assertCompactionCutValidity({
				armName: "amnesia-design-b",
				isPlain: false,
				compactions: [{ owner: "plain" }, { owner: "plain" }],
				minCompactions: 2,
				anyRuleKeptRaw: false,
			}),
		).toThrow(/delegated all compactions to plain Pi/);

		expect(() =>
			assertCompactionCutValidity({
				armName: "plain-pi",
				isPlain: true,
				compactions: [{ owner: "plain" }, { owner: "plain" }],
				minCompactions: 2,
				anyRuleKeptRaw: false,
			}),
		).not.toThrow();
	});

	it("normalizes relative paths and strips comments without corrupting URLs", () => {
		expect(normalizePath("./reports\\audit.json")).toBe("reports/audit.json");
		expect(normalizePath("/config/db.json")).toBe("config/db.json");
		expect(stripTsComments('const u = "https://a.test/x"; // X-Request-Id\n')).toBe('const u = "https://a.test/x"; \n');
	});

	it("builds default, tuned, and env-overridden worker configs with calibrated compaction mode", () => {
		const envKeys = [
			"PI_EVAL_WORKER_MODEL",
			"PI_EVAL_WORKER_PROVIDER",
			"PI_EVAL_OBSERVE_TOKENS",
			"PI_EVAL_WORKER_MEMORY_TOKENS",
			"PI_EVAL_SUMMARY_TOKENS",
		] as const;
		const saved = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
		try {
			for (const k of envKeys) delete process.env[k];

			const defCfg = buildAmnesiaWorkerConfig({
				armName: "amnesia-design-b",
				provider: "commandcode",
				defaultObserveAfterTokens: 14_000,
				compactAfterTokens: 45_000,
				summaryMaxTokens: 700,
			});
			expect(defCfg).toEqual({
				observeAfterTokens: 14_000,
				reflectAfterTokens: 0,
				compactAfterTokens: 45_000,
				compactAfterTokensMode: "calibrated",
				compactionSummaryMaxTokens: 700,
				arrivalCompressAfterTokens: 4_000,
				memoryPressureRatio: 0,
			});

			const tunedCfg = buildAmnesiaWorkerConfig({
				armName: "amnesia-tuned",
				provider: "commandcode",
				defaultObserveAfterTokens: 14_000,
				compactAfterTokens: 45_000,
				summaryMaxTokens: 700,
			});
			expect(tunedCfg).toEqual({
				observeAfterTokens: 24_750,
				reflectAfterTokens: 0,
				compactAfterTokens: 45_000,
				compactAfterTokensMode: "calibrated",
				compactionSummaryMaxTokens: 700,
				workerMemoryMaxTokens: 4_000,
				arrivalCompressAfterTokens: 4_000,
				memoryPressureRatio: 0,
			});

			process.env.PI_EVAL_WORKER_MODEL = "  deepseek/deepseek-v4.1-flash  ";
			process.env.PI_EVAL_WORKER_PROVIDER = "  custom-provider ";
			process.env.PI_EVAL_OBSERVE_TOKENS = "20000";
			process.env.PI_EVAL_WORKER_MEMORY_TOKENS = "3500";
			process.env.PI_EVAL_SUMMARY_TOKENS = "900";
			const envCfg = buildAmnesiaWorkerConfig({
				armName: "amnesia-design-b",
				provider: "commandcode",
				defaultObserveAfterTokens: 14_000,
				compactAfterTokens: 45_000,
				summaryMaxTokens: 700,
			});
			expect(envCfg.model).toEqual({
				provider: "custom-provider",
				id: "deepseek/deepseek-v4.1-flash",
				thinking: "low",
			});
			expect(envCfg.observeAfterTokens).toBe(20_000);
			expect(envCfg.workerMemoryMaxTokens).toBe(3_500);
			expect(envCfg.compactionSummaryMaxTokens).toBe(900);

			// Whitespace-only model is ignored; invalid numeric overrides fail fast
			process.env.PI_EVAL_WORKER_MODEL = "   ";
			delete process.env.PI_EVAL_OBSERVE_TOKENS;
			delete process.env.PI_EVAL_WORKER_MEMORY_TOKENS;
			delete process.env.PI_EVAL_SUMMARY_TOKENS;
			const blankModelCfg = buildAmnesiaWorkerConfig({
				armName: "amnesia-design-b",
				provider: "commandcode",
				defaultObserveAfterTokens: 14_000,
				compactAfterTokens: 45_000,
				summaryMaxTokens: 700,
			});
			expect(blankModelCfg.model).toBeUndefined();

			for (const bad of ["abc", "0", "-500", "12.5"]) {
				process.env.PI_EVAL_OBSERVE_TOKENS = bad;
				expect(() =>
					buildAmnesiaWorkerConfig({
						armName: "amnesia-design-b",
						provider: "commandcode",
						defaultObserveAfterTokens: 14_000,
						compactAfterTokens: 45_000,
						summaryMaxTokens: 700,
					}),
				).toThrow(/PI_EVAL_OBSERVE_TOKENS must be a positive integer/);
			}
		} finally {
			for (const k of envKeys) {
				if (saved[k] === undefined) delete process.env[k];
				else process.env[k] = saved[k];
			}
		}
	});

	it("aggregates token counts, errors, and per-stage USD costs without drift or non-numeric crashes", () => {
		const summary = summarizeRequestUsage([
			{
				stage: "foreground",
				usage: { input: 1000, cacheRead: 500, cacheWrite: 0, output: 100, cost: { total: 0.0000004 } },
			},
			{
				stage: "foreground",
				usage: { input: 1000, cacheRead: 0, cacheWrite: 0, output: 100, cost: { total: 0.0000004 } },
			},
			{
				stage: "observer",
				usage: { input: 2000, cacheRead: 100, cacheWrite: 50, output: 200, cost: { total: 0.000456 } },
			},
			{
				stage: "observer",
				usage: { input: Number.NaN, output: "bad", cost: { total: "0.01" } },
				error: "timeout",
			},
		]);
		expect(summary).toEqual({
			requests: 4,
			errors: 1,
			byStage: { foreground: 2, observer: 2 },
			input: 4000,
			cacheRead: 600,
			cacheWrite: 50,
			output: 400,
			costUsd: 0.000457,
			costByStage: { foreground: 0.000001, observer: 0.000456 },
		});
	});
});
