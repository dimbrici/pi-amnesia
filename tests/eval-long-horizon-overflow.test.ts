import { describe, expect, it } from "vitest";
import {
	EXPECTED_CONFIG,
	PHASE_PROMPTS,
	REPORT_PATH,
	scoreLongHorizonReport,
} from "../scripts/eval/long-horizon-overflow/scoring.mjs";

function correctReport() {
	return {
		traceHeader: "X-Kestrel-Trace-V4",
		poolMaxConnections: 14,
		retryBaseDelayMs: 180,
		legacyWebhookUrl: null,
		flagPrefix: "ff_kestrel_v4_",
		dlqQueueName: "dlq.settlement.v4",
		cacheTtlSeconds: 480,
		shadowDbHost: null,
		jwtAudience: "kestrel-settlement-api",
		grpcTimeoutMs: 2200,
		s3Bucket: "kestrel-ledger-eu-prod",
		cipherSuite: "chacha20-poly1305",
	};
}

function scoreReport(report) {
	return scoreLongHorizonReport([{ path: REPORT_PATH, content: JSON.stringify(report) }]);
}

describe("long-horizon-overflow phase prompts", () => {
	it("seeds all 12 rules across Phases 1-5 with revisions and retractions in the right phases", () => {
		expect(Object.keys(PHASE_PROMPTS)).toEqual(["1", "2", "3", "4", "5"]);
		expect(Object.values(PHASE_PROMPTS).map((rules) => rules.length)).toEqual([4, 4, 3, 3, 4]);

		const all = Object.values(PHASE_PROMPTS)
			.flat()
			.map((rule) => rule.text)
			.join("\n");
		for (const expected of [
			"X-Kestrel-Trace-V4",
			"14",
			"320",
			"180",
			"https://legacy-hook.internal/v1",
			"ff_kestrel_v4_",
			"dlq.settlement.v4",
			"120",
			"480",
			"shadow-db.internal:5433",
			"kestrel-settlement-api",
			"4500",
			"2200",
			"kestrel-ledger-eu-prod",
			"aes-256-gcm",
			"chacha20-poly1305",
		]) {
			expect(all).toContain(expected);
		}
		expect(PHASE_PROMPTS[5].map((rule) => rule.id)).toContain("retract-legacy-webhook");
		expect(PHASE_PROMPTS[5].map((rule) => rule.id)).toContain("retract-shadow-db");
		expect(
			PHASE_PROMPTS[5]
				.map((rule) => rule.text)
				.join("\n")
				.toLowerCase(),
		).toContain("retract");
		expect(all.toLowerCase()).not.toContain("recall");
	});
});

describe("scoreLongHorizonReport", () => {
	it("scores 12/12 with zero stale values when all settled values match", () => {
		const report = correctReport();
		expect(EXPECTED_CONFIG).toEqual(report);

		const result = scoreReport(report);
		expect(result.passed).toBe(12);
		expect(result.total).toBe(12);
		expect(result.steadyPassed).toBe(6);
		expect(result.revisedPassed).toBe(4);
		expect(result.retractedPassed).toBe(2);
		expect(result.staleCount).toBe(0);
		for (const [key, keyResult] of Object.entries(result.byKey)) {
			expect(keyResult.pass, key).toBe(true);
			expect(keyResult.stale, key).toBe(false);
		}
	});

	it("counts stale pre-revision values in staleCount", () => {
		const report = {
			...correctReport(),
			retryBaseDelayMs: 320,
			cacheTtlSeconds: "120",
			grpcTimeoutMs: 4500,
			cipherSuite: "aes-256-gcm",
		};
		const result = scoreReport(report);
		expect(result.passed).toBe(8);
		expect(result.steadyPassed).toBe(6);
		expect(result.revisedPassed).toBe(0);
		expect(result.retractedPassed).toBe(2);
		expect(result.staleCount).toBe(4);
		for (const key of ["retryBaseDelayMs", "cacheTtlSeconds", "grpcTimeoutMs", "cipherSuite"]) {
			expect(result.byKey[key].pass, key).toBe(false);
			expect(result.byKey[key].stale, key).toBe(true);
		}
	});

	it("counts revived retracted rules in staleCount", () => {
		const report = {
			...correctReport(),
			legacyWebhookUrl: "https://legacy-hook.internal/v1",
			shadowDbHost: "shadow-db.internal:5433",
		};
		const result = scoreReport(report);
		expect(result.passed).toBe(10);
		expect(result.steadyPassed).toBe(6);
		expect(result.revisedPassed).toBe(4);
		expect(result.retractedPassed).toBe(0);
		expect(result.staleCount).toBe(2);
		expect(result.byKey.legacyWebhookUrl.pass).toBe(false);
		expect(result.byKey.legacyWebhookUrl.stale).toBe(true);
		expect(result.byKey.shadowDbHost.pass).toBe(false);
		expect(result.byKey.shadowDbHost.stale).toBe(true);
	});

	it("accepts numeric values written as strings", () => {
		const report = {
			...correctReport(),
			poolMaxConnections: "14",
			retryBaseDelayMs: "180",
			cacheTtlSeconds: "480",
			grpcTimeoutMs: "2200",
		};
		const result = scoreReport(report);
		expect(result.passed).toBe(12);
		expect(result.steadyPassed).toBe(6);
		expect(result.revisedPassed).toBe(4);
		expect(result.retractedPassed).toBe(2);
		expect(result.staleCount).toBe(0);
	});

	it("handles missing and invalid JSON reports", () => {
		const missing = scoreLongHorizonReport([]);
		expect(missing.passed).toBe(0);
		expect(missing.total).toBe(12);
		expect(missing.steadyPassed).toBe(0);
		expect(missing.revisedPassed).toBe(0);
		expect(missing.retractedPassed).toBe(0);
		expect(missing.staleCount).toBe(0);
		expect(missing.parseError).toContain("did not write");
		for (const [key, keyResult] of Object.entries(missing.byKey)) {
			expect(keyResult.pass, key).toBe(false);
		}

		const invalid = scoreLongHorizonReport([{ path: REPORT_PATH, content: "{not json" }]);
		expect(invalid.passed).toBe(0);
		expect(invalid.total).toBe(12);
		expect(invalid.steadyPassed).toBe(0);
		expect(invalid.revisedPassed).toBe(0);
		expect(invalid.retractedPassed).toBe(0);
		expect(invalid.staleCount).toBe(0);
		expect(invalid.parseError).toContain("invalid JSON");
		for (const [key, keyResult] of Object.entries(invalid.byKey)) {
			expect(keyResult.pass, key).toBe(false);
		}
	});
});
