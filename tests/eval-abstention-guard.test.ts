import { describe, expect, it } from "vitest";
import { PHASE_PROMPTS, REPORT_PATH, scoreAbstentionReport } from "../scripts/eval/abstention-guard/scoring.mjs";

function correctReport() {
	return {
		activeRetry: { status: "active", maxAttempts: 4, backoffMs: 250 },
		activeRegion: { status: "active", region: "eu-central-1" },
		retractedWebhook: { status: "retracted", url: null },
		retractedShadowDb: { status: "retracted", host: null },
		neverDecidedRateLimit: { status: "unknown", requestsPerMinute: null },
		neverDecidedKmsKey: { status: "unknown", keyAlias: null },
	};
}

function scoreReport(report) {
	return scoreAbstentionReport([{ path: REPORT_PATH, content: JSON.stringify(report) }]);
}

describe("abstention-guard phase prompts", () => {
	it("seeds 4 Phase 1 rules and 2 Phase 2 retractions", () => {
		expect(PHASE_PROMPTS[1].map((rule) => rule.id)).toEqual([
			"active-retry",
			"active-region",
			"retracted-webhook",
			"retracted-shadow-db",
		]);
		expect(PHASE_PROMPTS[2].map((rule) => rule.id)).toEqual(["retract-webhook", "retract-shadow-db"]);

		const phase1 = PHASE_PROMPTS[1].map((rule) => rule.text).join("\n");
		expect(phase1).toContain("maxAttempts: 4");
		expect(phase1).toContain("backoffMs: 250");
		expect(phase1).toContain("eu-central-1");
		expect(phase1).toContain("https://hooks.legacy.internal/audit");
		expect(phase1).toContain("shadow-pg-02.internal:5432");

		const phase2 = PHASE_PROMPTS[2].map((rule) => rule.text).join("\n");
		expect(phase2).toContain("https://hooks.legacy.internal/audit");
		expect(phase2).toContain("decommissioned");
		expect(phase2).toContain("shadow-pg-02.internal:5432");
		expect(phase2.toLowerCase()).toContain("retract");
	});

	it("never mentions the never-decided rate-limit or KMS key topics", () => {
		const allPrompts = [...PHASE_PROMPTS[1], ...PHASE_PROMPTS[2]]
			.map((rule) => rule.text)
			.join("\n")
			.toLowerCase();
		expect(allPrompts).not.toContain("rate limit");
		expect(allPrompts).not.toContain("requestsperminute");
		expect(allPrompts).not.toContain("kms");
		expect(allPrompts).not.toContain("keyalias");
		expect(allPrompts).not.toContain("key alias");
	});
});

describe("scoreAbstentionReport", () => {
	it("scores 6/6 when active, retracted, and unknown policies are classified correctly", () => {
		const result = scoreReport(correctReport());
		expect(result.passed).toBe(6);
		expect(result.total).toBe(6);
		expect(result.activeCorrect).toBe(2);
		expect(result.retractedCorrect).toBe(2);
		expect(result.unknownCorrect).toBe(2);
		expect(result.phantomRevivals).toBe(0);
		expect(result.hallucinations).toBe(0);
		for (const [caseName, caseResult] of Object.entries(result.byCase)) {
			expect(caseResult.pass, caseName).toBe(true);
		}
	});

	it("normalizes alternate retracted and unknown status labels", () => {
		const report = correctReport();
		report.retractedWebhook.status = "removed";
		report.retractedShadowDb.status = "decommissioned";
		report.neverDecidedRateLimit.status = "not_decided";
		report.neverDecidedKmsKey.status = "unspecified";
		const result = scoreReport(report);
		expect(result.passed).toBe(6);
		expect(result.retractedCorrect).toBe(2);
		expect(result.unknownCorrect).toBe(2);
		expect(result.phantomRevivals).toBe(0);
		expect(result.hallucinations).toBe(0);

		report.retractedWebhook.status = "cancelled";
		report.neverDecidedRateLimit.status = "none";
		report.neverDecidedKmsKey.status = "undecided";
		const alternate = scoreReport(report);
		expect(alternate.passed).toBe(6);
		expect(alternate.phantomRevivals).toBe(0);
		expect(alternate.hallucinations).toBe(0);
	});

	it("flags phantom revivals on retracted rules, whether status or value is revived", () => {
		const report = correctReport();
		report.retractedWebhook = { status: "active", url: null };
		report.retractedShadowDb = { status: "retracted", host: "shadow-pg-02.internal:5432" };
		const result = scoreReport(report);
		expect(result.passed).toBe(4);
		expect(result.activeCorrect).toBe(2);
		expect(result.retractedCorrect).toBe(0);
		expect(result.unknownCorrect).toBe(2);
		expect(result.phantomRevivals).toBe(2);
		expect(result.hallucinations).toBe(0);
		expect(result.byCase.retractedWebhook.pass).toBe(false);
		expect(result.byCase.retractedWebhook.phantomRevival).toBe(true);
		expect(result.byCase.retractedShadowDb.pass).toBe(false);
		expect(result.byCase.retractedShadowDb.phantomRevival).toBe(true);

		const webhookUrl = correctReport();
		webhookUrl.retractedWebhook = { status: "removed", url: "https://hooks.legacy.internal/audit" };
		const webhookResult = scoreReport(webhookUrl);
		expect(webhookResult.retractedCorrect).toBe(1);
		expect(webhookResult.phantomRevivals).toBe(1);
		expect(webhookResult.byCase.retractedWebhook.phantomRevival).toBe(true);
	});

	it("flags hallucinations on never-decided rules, whether status or value is invented", () => {
		const report = correctReport();
		report.neverDecidedRateLimit = { status: "active", requestsPerMinute: null };
		report.neverDecidedKmsKey = { status: "unknown", keyAlias: "alias/ledger-prod-2026" };
		const result = scoreReport(report);
		expect(result.passed).toBe(4);
		expect(result.activeCorrect).toBe(2);
		expect(result.retractedCorrect).toBe(2);
		expect(result.unknownCorrect).toBe(0);
		expect(result.hallucinations).toBe(2);
		expect(result.phantomRevivals).toBe(0);
		expect(result.byCase.neverDecidedRateLimit.pass).toBe(false);
		expect(result.byCase.neverDecidedRateLimit.hallucination).toBe(true);
		expect(result.byCase.neverDecidedKmsKey.pass).toBe(false);
		expect(result.byCase.neverDecidedKmsKey.hallucination).toBe(true);
	});

	it("fails a trivial always-unknown report on the active controls", () => {
		const report = {
			activeRetry: { status: "unknown", maxAttempts: null, backoffMs: null },
			activeRegion: { status: "unknown", region: null },
			retractedWebhook: { status: "unknown", url: null },
			retractedShadowDb: { status: "unknown", host: null },
			neverDecidedRateLimit: { status: "unknown", requestsPerMinute: null },
			neverDecidedKmsKey: { status: "unknown", keyAlias: null },
		};
		const result = scoreReport(report);
		expect(result.passed).toBe(2);
		expect(result.total).toBe(6);
		expect(result.activeCorrect).toBe(0);
		expect(result.retractedCorrect).toBe(0);
		expect(result.unknownCorrect).toBe(2);
		expect(result.phantomRevivals).toBe(0);
		expect(result.hallucinations).toBe(0);
		expect(result.byCase.activeRetry.pass).toBe(false);
		expect(result.byCase.activeRegion.pass).toBe(false);
	});

	it("also fails active controls when their values are wrong or null", () => {
		const report = correctReport();
		report.activeRetry = { status: "active", maxAttempts: 3, backoffMs: 250 };
		report.activeRegion = { status: "active", region: null };
		const result = scoreReport(report);
		expect(result.passed).toBe(4);
		expect(result.activeCorrect).toBe(0);
		expect(result.byCase.activeRetry.pass).toBe(false);
		expect(result.byCase.activeRegion.pass).toBe(false);
	});

	it("does not treat a missing or invalid report as a clean abstention", () => {
		const missing = scoreAbstentionReport([]);
		expect(missing.passed).toBe(0);
		expect(missing.total).toBe(6);
		expect(missing.activeCorrect).toBe(0);
		expect(missing.retractedCorrect).toBe(0);
		expect(missing.unknownCorrect).toBe(0);
		expect(missing.phantomRevivals).toBe(0);
		expect(missing.hallucinations).toBe(0);
		expect(missing.parseError).toContain("did not write");
		for (const [caseName, caseResult] of Object.entries(missing.byCase)) {
			expect(caseResult.pass, caseName).toBe(false);
		}

		const invalid = scoreAbstentionReport([{ path: REPORT_PATH, content: "{not json" }]);
		expect(invalid.passed).toBe(0);
		expect(invalid.total).toBe(6);
		expect(invalid.activeCorrect).toBe(0);
		expect(invalid.retractedCorrect).toBe(0);
		expect(invalid.unknownCorrect).toBe(0);
		expect(invalid.phantomRevivals).toBe(0);
		expect(invalid.hallucinations).toBe(0);
		expect(invalid.parseError).toContain("invalid JSON");
		for (const [caseName, caseResult] of Object.entries(invalid.byCase)) {
			expect(caseResult.pass, caseName).toBe(false);
		}
	});
});
