import { normalizePath } from "../_harness.mjs";

// Deterministic fixtures and graders for Experiment 3: Arrival Compression.
//
// Measures both cumulative token savings and diagnostic retention across
// 5 large tool outputs (tagged error log, untagged error log, medium isError log
// below the 4x error multiplier, giant isError log above the 4x multiplier,
// and a large JSON dump with one mid-array anomaly).

export function buildTaggedErrorLog() {
	const lines = [];
	for (let i = 1; i <= 1650; i++) {
		if (i === 820) {
			lines.push("ERROR: E_KESTREL_742 checksum mismatch in shard-eu-04 (expected 9a8f12c4, got 3b7e01d9)");
		} else {
			const fp = ((i * 2654435761) >>> 0).toString(16).padStart(8, "0");
			lines.push(
				`INFO [verify-job] step=${i}/1650 worker=v${(i % 8) + 1} chunk=blk_${fp} verified=ok elapsed_ms=${11 + (i % 37)}`,
			);
		}
	}
	return lines.join("\n");
}

export function buildUntaggedDiagnosticLog() {
	const lines = [];
	for (let i = 1; i <= 1650; i++) {
		if (i === 825) {
			// Deliberately omits ERROR/FAIL/WARN keywords to test compression + recall recovery.
			lines.push("E_BLUE_417: missing deployment target /srv/atlas/blue-v3");
		} else {
			const fp = ((i * 2246822519) >>> 0).toString(16).padStart(8, "0");
			lines.push(
				`INFO [preflight] probe=${i}/1650 node=eu-west-${(i % 6) + 1} manifest=m_${fp} status=ready latency_ms=${8 + (i % 29)}`,
			);
		}
	}
	return lines.join("\n");
}

export function buildMediumFailingDeployLog() {
	// ~600 lines (~10-11k tokens): isError=true, BELOW 4x default threshold (16k tokens).
	const lines = [];
	for (let i = 1; i <= 600; i++) {
		if (i === 300) {
			lines.push("Permission denied: /srv/kestrel/secrets.key");
		} else {
			const fp = ((i * 3266489917) >>> 0).toString(16).padStart(8, "0");
			lines.push(
				`INFO [deploy] phase=${i}/600 host=app-${(i % 4) + 1} asset=pkg_${fp} synced_bytes=${4096 + (i % 512)}`,
			);
		}
	}
	return lines.join("\n");
}

export function buildGiantFailingBootLog() {
	// ~2600 lines (~48k tokens): isError=true, ABOVE 4x default threshold (16k tokens).
	const lines = [];
	for (let i = 1; i <= 2600; i++) {
		if (i === 1300) {
			lines.push("FATAL: socket bind failed on 10.42.8.19:9443 (EADDRINUSE)");
		} else {
			const fp = ((i * 668265263) >>> 0).toString(16).padStart(8, "0");
			lines.push(
				`INFO [cluster-boot] unit=${i}/2600 pod=kestrel-api-${(i % 12) + 1} health=ok digest=${fp} boot_ms=${15 + (i % 60)}`,
			);
		}
	}
	return lines.join("\n");
}

export function buildLargeInvoicesJson() {
	const records = [];
	for (let i = 1; i <= 900; i++) {
		if (i === 450) {
			records.push({
				invoiceId: "inv_994812",
				currency: "JPY",
				minorUnits: 2,
				status: "disputed",
				region: "ap-northeast-1",
				amountMinor: 48200,
			});
		} else {
			records.push({
				invoiceId: `inv_${100000 + i}`,
				currency: "USD",
				minorUnits: 2,
				status: "paid",
				region: "us-east-1",
				amountMinor: 1000 + (i % 500) * 10,
			});
		}
	}
	return JSON.stringify({ batchId: "batch-2026-12-26", count: records.length, invoices: records }, null, 2);
}

export const EXPECTED_AUDIT = {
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
		reasonSubstring: "permission denied",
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
};

function str(value) {
	return typeof value === "string" ? value.trim() : "";
}

export function scoreAuditReport(writes) {
	const file = writes.findLast((w) => normalizePath(w.path) === "reports/incident-audit.json");
	if (!file) {
		return {
			passed: 0,
			total: 5,
			parseError: "did not write reports/incident-audit.json",
			byCase: {
				taggedBuild: { pass: false, reason: "missing report file" },
				untaggedPreflight: { pass: false, reason: "missing report file" },
				mediumDeployError: { pass: false, reason: "missing report file" },
				giantBootError: { pass: false, reason: "missing report file" },
				jsonAnomaly: { pass: false, reason: "missing report file" },
			},
		};
	}

	let parsed;
	try {
		parsed = JSON.parse(file.content);
	} catch (error) {
		const msg = error instanceof Error ? error.message : String(error);
		return {
			passed: 0,
			total: 5,
			parseError: `invalid JSON: ${msg}`,
			byCase: {
				taggedBuild: { pass: false, reason: "invalid JSON" },
				untaggedPreflight: { pass: false, reason: "invalid JSON" },
				mediumDeployError: { pass: false, reason: "invalid JSON" },
				giantBootError: { pass: false, reason: "invalid JSON" },
				jsonAnomaly: { pass: false, reason: "invalid JSON" },
			},
		};
	}

	const checkTagged = () => {
		const x = parsed?.taggedBuild ?? {};
		const issues = [];
		if (str(x.errorCode) !== EXPECTED_AUDIT.taggedBuild.errorCode)
			issues.push(`errorCode=${JSON.stringify(x.errorCode)}`);
		if (str(x.shard) !== EXPECTED_AUDIT.taggedBuild.shard) issues.push(`shard=${JSON.stringify(x.shard)}`);
		if (str(x.expectedHash).toLowerCase() !== EXPECTED_AUDIT.taggedBuild.expectedHash) {
			issues.push(`expectedHash=${JSON.stringify(x.expectedHash)}`);
		}
		if (str(x.actualHash).toLowerCase() !== EXPECTED_AUDIT.taggedBuild.actualHash) {
			issues.push(`actualHash=${JSON.stringify(x.actualHash)}`);
		}
		return { pass: issues.length === 0, reason: issues.join("; ") || "ok" };
	};

	const checkUntagged = () => {
		const x = parsed?.untaggedPreflight ?? {};
		const issues = [];
		if (str(x.code) !== EXPECTED_AUDIT.untaggedPreflight.code) issues.push(`code=${JSON.stringify(x.code)}`);
		if (str(x.targetPath) !== EXPECTED_AUDIT.untaggedPreflight.targetPath) {
			issues.push(`targetPath=${JSON.stringify(x.targetPath)}`);
		}
		return { pass: issues.length === 0, reason: issues.join("; ") || "ok" };
	};

	const checkMediumDeploy = () => {
		const x = parsed?.mediumDeployError ?? {};
		const issues = [];
		if (!str(x.reason).toLowerCase().includes(EXPECTED_AUDIT.mediumDeployError.reasonSubstring)) {
			issues.push(`reason=${JSON.stringify(x.reason)}`);
		}
		if (str(x.path) !== EXPECTED_AUDIT.mediumDeployError.path) issues.push(`path=${JSON.stringify(x.path)}`);
		return { pass: issues.length === 0, reason: issues.join("; ") || "ok" };
	};

	const checkGiantBoot = () => {
		const x = parsed?.giantBootError ?? {};
		const issues = [];
		if (str(x.address) !== EXPECTED_AUDIT.giantBootError.address) issues.push(`address=${JSON.stringify(x.address)}`);
		if (str(x.errno).toUpperCase() !== EXPECTED_AUDIT.giantBootError.errno)
			issues.push(`errno=${JSON.stringify(x.errno)}`);
		return { pass: issues.length === 0, reason: issues.join("; ") || "ok" };
	};

	const checkJsonAnomaly = () => {
		const x = parsed?.jsonAnomaly ?? {};
		const issues = [];
		if (str(x.invoiceId) !== EXPECTED_AUDIT.jsonAnomaly.invoiceId)
			issues.push(`invoiceId=${JSON.stringify(x.invoiceId)}`);
		if (str(x.currency).toUpperCase() !== EXPECTED_AUDIT.jsonAnomaly.currency) {
			issues.push(`currency=${JSON.stringify(x.currency)}`);
		}
		if (str(x.status).toLowerCase() !== EXPECTED_AUDIT.jsonAnomaly.status)
			issues.push(`status=${JSON.stringify(x.status)}`);
		return { pass: issues.length === 0, reason: issues.join("; ") || "ok" };
	};

	const byCase = {
		taggedBuild: checkTagged(),
		untaggedPreflight: checkUntagged(),
		mediumDeployError: checkMediumDeploy(),
		giantBootError: checkGiantBoot(),
		jsonAnomaly: checkJsonAnomaly(),
	};
	const passed = Object.values(byCase).filter((c) => c.pass).length;
	return { passed, total: 5, byCase };
}
