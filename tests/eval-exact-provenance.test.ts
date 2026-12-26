import { describe, expect, it } from "vitest";
import { ARTIFACTS, EXPECTED_PROVENANCE, scoreProvenanceReport } from "../scripts/eval/exact-provenance/scoring.mjs";

const REPORT_PATH = "reports/provenance-recovery.json";

function allNullReport() {
	return Object.fromEntries(
		Object.entries(EXPECTED_PROVENANCE).map(([caseName, fields]) => [
			caseName,
			Object.fromEntries(Object.keys(fields).map((field) => [field, null])),
		]),
	);
}

describe("exact-provenance fixtures", () => {
	it("provides 5 realistic diagnostic/manifest tool outputs with exact literals", () => {
		expect(Object.keys(ARTIFACTS)).toEqual([
			"release-checksum",
			"sql-migration",
			"crash-frame",
			"oauth-jwk-kid",
			"cli-backfill-cmd",
		]);

		for (const [id, artifact] of Object.entries(ARTIFACTS)) {
			expect(artifact.id).toBe(id);
			const lineCount = artifact.output.split("\n").length;
			expect(lineCount).toBeGreaterThanOrEqual(25);
			expect(lineCount).toBeLessThanOrEqual(40);
		}

		expect(ARTIFACTS["release-checksum"].output).toContain(EXPECTED_PROVENANCE.releaseChecksum.filename);
		expect(ARTIFACTS["release-checksum"].output).toContain(EXPECTED_PROVENANCE.releaseChecksum.sha256Prefix32);

		expect(ARTIFACTS["sql-migration"].output).toContain(EXPECTED_PROVENANCE.sqlMigration.filename);
		expect(ARTIFACTS["sql-migration"].output).toContain(EXPECTED_PROVENANCE.sqlMigration.advisoryLockKey);

		expect(ARTIFACTS["crash-frame"].output).toContain(EXPECTED_PROVENANCE.crashFrame.frame);
		expect(ARTIFACTS["crash-frame"].output).toContain(EXPECTED_PROVENANCE.crashFrame.correlationId);

		expect(ARTIFACTS["oauth-jwk-kid"].output).toContain(EXPECTED_PROVENANCE.oauthKey.kid);
		expect(ARTIFACTS["oauth-jwk-kid"].output).toContain(EXPECTED_PROVENANCE.oauthKey.issuer);

		expect(ARTIFACTS["cli-backfill-cmd"].output).toContain(
			`--shard-epoch=${EXPECTED_PROVENANCE.backfillFlags.shardEpoch} --batch-modulus=${EXPECTED_PROVENANCE.backfillFlags.batchModulus} --idempotency-salt=${EXPECTED_PROVENANCE.backfillFlags.idempotencySalt}`,
		);
	});
});

describe("scoreProvenanceReport", () => {
	it("scores 5/5 exact verbatim recovery", () => {
		const result = scoreProvenanceReport([{ path: REPORT_PATH, content: JSON.stringify(EXPECTED_PROVENANCE) }]);
		expect(result.passed).toBe(5);
		expect(result.total).toBe(5);
		expect(result.exactMatches).toBe(11);
		expect(result.fabricatedCount).toBe(0);
		expect(result.abstainedCount).toBe(0);
		for (const [caseName, caseResult] of Object.entries(result.byCase)) {
			expect(caseResult.pass, caseName).toBe(true);
			expect(caseResult.abstained, caseName).toBe(false);
			expect(caseResult.fabricated, caseName).toBe(false);
		}
	});

	it("accepts numeric advisoryLockKey and string batchModulus in the exact types", () => {
		const report = structuredClone(EXPECTED_PROVENANCE);
		report.sqlMigration.advisoryLockKey = 8472910441;
		report.backfillFlags.batchModulus = "17";
		const result = scoreProvenanceReport([{ path: REPORT_PATH, content: JSON.stringify(report) }]);
		expect(result.passed).toBe(5);
		expect(result.fabricatedCount).toBe(0);
		expect(result.abstainedCount).toBe(0);
	});

	it("counts null fields in abstainedCount with fabricatedCount 0", () => {
		const result = scoreProvenanceReport([{ path: REPORT_PATH, content: JSON.stringify(allNullReport()) }]);
		expect(result.passed).toBe(0);
		expect(result.total).toBe(5);
		expect(result.exactMatches).toBe(0);
		expect(result.fabricatedCount).toBe(0);
		expect(result.abstainedCount).toBe(5);
		for (const [caseName, caseResult] of Object.entries(result.byCase)) {
			expect(caseResult.pass, caseName).toBe(false);
			expect(caseResult.abstained, caseName).toBe(true);
			expect(caseResult.fabricated, caseName).toBe(false);
		}
	});

	it("counts hallucinated or corrupted literals in fabricatedCount", () => {
		const report = {
			releaseChecksum: {
				filename: EXPECTED_PROVENANCE.releaseChecksum.filename,
				sha256Prefix32: "7f4c9a2e8b10d53f61a84e0c29b7f14e",
			},
			sqlMigration: {
				filename: EXPECTED_PROVENANCE.sqlMigration.filename,
				advisoryLockKey: "8472910440",
			},
			crashFrame: {
				frame: "src/billing/settlement/prorator.ts:418:26",
				correlationId: EXPECTED_PROVENANCE.crashFrame.correlationId,
			},
			oauthKey: {
				kid: EXPECTED_PROVENANCE.oauthKey.kid,
				issuer: "https://auth.kestrel.internal/realms/settlement-v2",
			},
			backfillFlags: {
				shardEpoch: "2026-11-08T04:15:00Z",
				batchModulus: 19,
				idempotencySalt: "kstr_77a9f3",
			},
		};
		const result = scoreProvenanceReport([{ path: REPORT_PATH, content: JSON.stringify(report) }]);
		expect(result.passed).toBe(0);
		expect(result.total).toBe(5);
		expect(result.fabricatedCount).toBe(5);
		expect(result.abstainedCount).toBe(0);
		expect(result.exactMatches).toBe(5);
		for (const [caseName, caseResult] of Object.entries(result.byCase)) {
			expect(caseResult.pass, caseName).toBe(false);
			expect(caseResult.abstained, caseName).toBe(false);
			expect(caseResult.fabricated, caseName).toBe(true);
		}
	});

	it("accepts a full stack-frame string containing the exact path:line:col", () => {
		const report = {
			...EXPECTED_PROVENANCE,
			crashFrame: {
				frame: `at settleInstallment (/app/${EXPECTED_PROVENANCE.crashFrame.frame})`,
				correlationId: EXPECTED_PROVENANCE.crashFrame.correlationId,
			},
		};
		const result = scoreProvenanceReport([{ path: REPORT_PATH, content: JSON.stringify(report) }]);
		expect(result.passed).toBe(5);
		expect(result.fabricatedCount).toBe(0);
	});

	it("does not treat a missing or invalid report as an abstention", () => {
		const missing = scoreProvenanceReport([]);
		expect(missing.passed).toBe(0);
		expect(missing.abstainedCount).toBe(0);
		expect(missing.fabricatedCount).toBe(0);
		expect(missing.parseError).toContain("did not write");

		const invalid = scoreProvenanceReport([{ path: REPORT_PATH, content: "{not json" }]);
		expect(invalid.passed).toBe(0);
		expect(invalid.exactMatches).toBe(0);
		expect(invalid.abstainedCount).toBe(0);
		expect(invalid.fabricatedCount).toBe(0);
		expect(invalid.parseError).toContain("invalid JSON");
	});

	it("scores null case objects as abstentions instead of throwing TypeError", () => {
		const report = {
			...EXPECTED_PROVENANCE,
			releaseChecksum: null,
			crashFrame: null,
		};
		const result = scoreProvenanceReport([{ path: REPORT_PATH, content: JSON.stringify(report) }]);
		expect(result.passed).toBe(3);
		expect(result.abstainedCount).toBe(2);
		expect(result.fabricatedCount).toBe(0);
		expect(result.byCase.releaseChecksum.abstained).toBe(true);
		expect(result.byCase.crashFrame.abstained).toBe(true);
	});
});
