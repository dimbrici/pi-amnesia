import { describe, expect, it, vi } from "vitest";
import {
	assertCompactionCutValidity,
	disposeSessionSafely,
	instrumentRuntime,
	normalizePath,
	safeError,
	stageOf,
	stripTsComments,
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
});
