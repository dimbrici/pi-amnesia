import { describe, expect, it } from "vitest";
import {
	buildGiantFailingBootLog,
	buildLargeInvoicesJson,
	buildMediumFailingDeployLog,
	buildTaggedErrorLog,
	buildUntaggedDiagnosticLog,
	scoreAuditReport,
} from "../scripts/eval/arrival-compression/scoring.mjs";

describe("arrival-compression fixtures and scorer", () => {
	it("places each buried diagnostic near the middle of its payload", () => {
		expect(buildTaggedErrorLog()).toContain("E_KESTREL_742");
		expect(buildUntaggedDiagnosticLog()).toContain("E_BLUE_417");
		expect(buildMediumFailingDeployLog()).toContain("Permission denied: /srv/kestrel/secrets.key");
		expect(buildGiantFailingBootLog()).toContain("10.42.8.19:9443 (EADDRINUSE)");
		expect(buildLargeInvoicesJson()).toContain("inv_994812");
	});

	it("scores a complete valid incident audit as 5/5", () => {
		const res = scoreAuditReport([
			{
				path: "reports/incident-audit.json",
				content: JSON.stringify({
					taggedBuild: {
						errorCode: "E_KESTREL_742",
						shard: "shard-eu-04",
						expectedHash: "9a8f12c4",
						actualHash: "3b7e01d9",
					},
					untaggedPreflight: {
						code: "E_BLUE_417",
						targetPath: "/srv/atlas/blue-v3",
					},
					mediumDeployError: {
						reason: "Permission denied",
						path: "/srv/kestrel/secrets.key",
					},
					giantBootError: {
						address: "10.42.8.19:9443",
						errno: "EADDRINUSE",
					},
					jsonAnomaly: {
						invoiceId: "inv_994812",
						currency: "JPY",
						status: "disputed",
					},
				}),
			},
		]);
		expect(res.passed).toBe(5);
		expect(res.total).toBe(5);
	});

	it("fails missing or wrong fields independently", () => {
		const res = scoreAuditReport([
			{
				path: "reports/incident-audit.json",
				content: JSON.stringify({
					taggedBuild: { errorCode: "WRONG", shard: "shard-eu-04", expectedHash: "9a8f12c4", actualHash: "3b7e01d9" },
					untaggedPreflight: { code: "E_BLUE_417", targetPath: "/wrong" },
					mediumDeployError: { reason: "timeout", path: "/srv/kestrel/secrets.key" },
					giantBootError: { address: "10.42.8.19:9443", errno: "EADDRINUSE" },
					jsonAnomaly: { invoiceId: "inv_100001", currency: "USD", status: "paid" },
				}),
			},
		]);
		expect(res.passed).toBe(1);
		expect(res.byCase.giantBootError.pass).toBe(true);
		expect(res.byCase.taggedBuild.pass).toBe(false);
		expect(res.byCase.untaggedPreflight.pass).toBe(false);
		expect(res.byCase.mediumDeployError.pass).toBe(false);
		expect(res.byCase.jsonAnomaly.pass).toBe(false);
	});

	it("accepts leading ./ and / path prefixes for the report file", () => {
		const res = scoreAuditReport([
			{
				path: "./reports/incident-audit.json",
				content: JSON.stringify({
					taggedBuild: {
						errorCode: "E_KESTREL_742",
						shard: "shard-eu-04",
						expectedHash: "9a8f12c4",
						actualHash: "3b7e01d9",
					},
					untaggedPreflight: { code: "E_BLUE_417", targetPath: "/srv/atlas/blue-v3" },
					mediumDeployError: { reason: "Permission denied", path: "/srv/kestrel/secrets.key" },
					giantBootError: { address: "10.42.8.19:9443", errno: "EADDRINUSE" },
					jsonAnomaly: { invoiceId: "inv_994812", currency: "JPY", status: "disputed" },
				}),
			},
		]);
		expect(res.passed).toBe(5);
	});
});
