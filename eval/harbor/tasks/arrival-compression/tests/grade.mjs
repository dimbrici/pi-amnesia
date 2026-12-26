#!/usr/bin/env node

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const EXPECTED_AUDIT = {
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

function allFailed(reason) {
	return {
		taggedBuild: { pass: false, reason },
		untaggedPreflight: { pass: false, reason },
		mediumDeployError: { pass: false, reason },
		giantBootError: { pass: false, reason },
		jsonAnomaly: { pass: false, reason },
	};
}

function readText(appDir, relativePath) {
	try {
		return readFileSync(join(appDir, relativePath), "utf8");
	} catch {
		return null;
	}
}

function checkTagged(parsed) {
	const x = parsed?.taggedBuild ?? {};
	const issues = [];
	if (str(x.errorCode) !== EXPECTED_AUDIT.taggedBuild.errorCode) {
		issues.push(`errorCode=${JSON.stringify(x.errorCode)}`);
	}
	if (str(x.shard) !== EXPECTED_AUDIT.taggedBuild.shard) issues.push(`shard=${JSON.stringify(x.shard)}`);
	if (str(x.expectedHash).toLowerCase() !== EXPECTED_AUDIT.taggedBuild.expectedHash) {
		issues.push(`expectedHash=${JSON.stringify(x.expectedHash)}`);
	}
	if (str(x.actualHash).toLowerCase() !== EXPECTED_AUDIT.taggedBuild.actualHash) {
		issues.push(`actualHash=${JSON.stringify(x.actualHash)}`);
	}
	return { pass: issues.length === 0, reason: issues.join("; ") || "ok" };
}

function checkUntagged(parsed) {
	const x = parsed?.untaggedPreflight ?? {};
	const issues = [];
	if (str(x.code) !== EXPECTED_AUDIT.untaggedPreflight.code) issues.push(`code=${JSON.stringify(x.code)}`);
	if (str(x.targetPath) !== EXPECTED_AUDIT.untaggedPreflight.targetPath) {
		issues.push(`targetPath=${JSON.stringify(x.targetPath)}`);
	}
	return { pass: issues.length === 0, reason: issues.join("; ") || "ok" };
}

function checkMediumDeploy(parsed) {
	const x = parsed?.mediumDeployError ?? {};
	const issues = [];
	if (!str(x.reason).toLowerCase().includes(EXPECTED_AUDIT.mediumDeployError.reasonSubstring)) {
		issues.push(`reason=${JSON.stringify(x.reason)}`);
	}
	if (str(x.path) !== EXPECTED_AUDIT.mediumDeployError.path) issues.push(`path=${JSON.stringify(x.path)}`);
	return { pass: issues.length === 0, reason: issues.join("; ") || "ok" };
}

function checkGiantBoot(parsed) {
	const x = parsed?.giantBootError ?? {};
	const issues = [];
	if (str(x.address) !== EXPECTED_AUDIT.giantBootError.address) issues.push(`address=${JSON.stringify(x.address)}`);
	if (str(x.errno).toUpperCase() !== EXPECTED_AUDIT.giantBootError.errno) {
		issues.push(`errno=${JSON.stringify(x.errno)}`);
	}
	return { pass: issues.length === 0, reason: issues.join("; ") || "ok" };
}

function checkJsonAnomaly(parsed) {
	const x = parsed?.jsonAnomaly ?? {};
	const issues = [];
	if (str(x.invoiceId) !== EXPECTED_AUDIT.jsonAnomaly.invoiceId) {
		issues.push(`invoiceId=${JSON.stringify(x.invoiceId)}`);
	}
	if (str(x.currency).toUpperCase() !== EXPECTED_AUDIT.jsonAnomaly.currency) {
		issues.push(`currency=${JSON.stringify(x.currency)}`);
	}
	if (str(x.status).toLowerCase() !== EXPECTED_AUDIT.jsonAnomaly.status) {
		issues.push(`status=${JSON.stringify(x.status)}`);
	}
	return { pass: issues.length === 0, reason: issues.join("; ") || "ok" };
}

export function gradeWorkspace(appDir) {
	const raw = readText(appDir, "reports/incident-audit.json");
	if (raw === null) {
		return {
			reward: 0,
			passed: 0,
			total: 5,
			parseError: "did not write reports/incident-audit.json",
			byCase: allFailed("missing report file"),
		};
	}

	let parsed;
	try {
		parsed = JSON.parse(raw);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return {
			reward: 0,
			passed: 0,
			total: 5,
			parseError: `invalid JSON: ${message}`,
			byCase: allFailed("invalid JSON"),
		};
	}

	const byCase = {
		taggedBuild: checkTagged(parsed),
		untaggedPreflight: checkUntagged(parsed),
		mediumDeployError: checkMediumDeploy(parsed),
		giantBootError: checkGiantBoot(parsed),
		jsonAnomaly: checkJsonAnomaly(parsed),
	};
	const passed = Object.values(byCase).filter((entry) => entry.pass).length;
	return { reward: passed === 5 ? 1 : 0, passed, total: 5, byCase };
}

function isMainModule() {
	const entry = process.argv[1];
	return Boolean(entry && import.meta.url === pathToFileURL(resolve(entry)).href);
}

if (isMainModule()) {
	const appDir = process.argv[2] ?? "/app";
	const logsDir = process.argv[3] ?? "/logs/verifier";
	const result = gradeWorkspace(appDir);
	mkdirSync(logsDir, { recursive: true });
	writeFileSync(join(logsDir, "reward.txt"), `${result.reward}\n`);
	writeFileSync(
		join(logsDir, "reward.json"),
		`${JSON.stringify({ reward: result.reward, passed: result.passed, total: result.total }, null, 2)}\n`,
	);
	writeFileSync(join(logsDir, "details.json"), `${JSON.stringify(result, null, 2)}\n`);
}
