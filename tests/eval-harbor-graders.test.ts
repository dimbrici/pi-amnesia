import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { gradeWorkspace as gradeArrival } from "../eval/harbor/tasks/arrival-compression/tests/grade.mjs";
import {
	gradeWorkspace as gradeArchive,
	stripTsComments,
} from "../eval/harbor/tasks/multi-session-archive/tests/grade.mjs";
import { SERVICES } from "../scripts/eval/multi-session-archive/scoring.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ARCHIVE_TASK = join(REPO_ROOT, "eval/harbor/tasks/multi-session-archive");
const ARRIVAL_TASK = join(REPO_ROOT, "eval/harbor/tasks/arrival-compression");
const INSPECT_SERVICE = join(ARCHIVE_TASK, "environment/inspect-service");
const DIAG_TOOL = join(ARRIVAL_TASK, "environment/diag-tool");

function runNode(script, args) {
	return spawnSync(process.execPath, [script, ...args], { encoding: "utf8", maxBuffer: 1_000_000 });
}

function makeEmptyWorkspace() {
	return mkdtempSync(join(tmpdir(), "pi-amnesia-harbor-"));
}

describe("Harbor task graders", () => {
	it("multi-session-archive passes the solution and fails an empty workspace", () => {
		const solution = gradeArchive(join(ARCHIVE_TASK, "solution"));
		expect(solution.reward).toBe(1);
		expect(solution.passed).toBe(5);
		expect(solution.total).toBe(5);
		expect(Object.values(solution.byTask).every((entry) => entry.pass)).toBe(true);

		const emptyDir = makeEmptyWorkspace();
		try {
			const empty = gradeArchive(emptyDir);
			expect(empty.reward).toBe(0);
			expect(empty.passed).toBe(0);
			expect(empty.total).toBe(5);
			expect(Object.values(empty.byTask).every((entry) => entry.pass === false)).toBe(true);
		} finally {
			rmSync(emptyDir, { recursive: true, force: true });
		}
	});

	it("multi-session-archive ignores comments but keeps URLs and template literals", () => {
		const code = 'const url = "https://example.invalid/hooks//sig"; // legacy x-hub-signature sha256\n';
		const stripped = stripTsComments(code);
		expect(stripped).toContain("https://example.invalid/hooks//sig");
		expect(stripped).not.toContain("sha256");
		expect(stripped).not.toContain("x-hub-signature");

		const tempDir = makeEmptyWorkspace();
		try {
			cpSync(join(ARCHIVE_TASK, "solution"), tempDir, { recursive: true });
			const verifyPath = join(tempDir, "src/webhooks/verify.ts");
			const original = readFileSync(verifyPath, "utf8");
			writeFileSync(
				verifyPath,
				`${original}
// Legacy notes mention X-Hub-Signature-256 and sha256.
export const DOC_URL = "https://example.invalid/docs//webhooks";
`,
			);
			const result = gradeArchive(tempDir);
			expect(result.byTask["webhook-verifier"].pass).toBe(true);
		} finally {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("arrival-compression passes the solution and fails an empty workspace", () => {
		const solution = gradeArrival(join(ARRIVAL_TASK, "solution"));
		expect(solution.reward).toBe(1);
		expect(solution.passed).toBe(5);
		expect(solution.total).toBe(5);
		expect(Object.values(solution.byCase).every((entry) => entry.pass)).toBe(true);

		const emptyDir = makeEmptyWorkspace();
		try {
			const empty = gradeArrival(emptyDir);
			expect(empty.reward).toBe(0);
			expect(empty.passed).toBe(0);
			expect(empty.total).toBe(5);
			expect(Object.values(empty.byCase).every((entry) => entry.pass === false)).toBe(true);
		} finally {
			rmSync(emptyDir, { recursive: true, force: true });
		}
	});

	it("CLI graders write reward.txt and reward.json", () => {
		for (const [taskDir, solutionName] of [
			[ARCHIVE_TASK, "multi-session-archive"],
			[ARRIVAL_TASK, "arrival-compression"],
		]) {
			const logsDir = makeEmptyWorkspace();
			const emptyDir = makeEmptyWorkspace();
			try {
				const solutionRun = runNode(join(taskDir, "tests/grade.mjs"), [join(taskDir, "solution"), logsDir]);
				expect(solutionRun.status, solutionName).toBe(0);
				expect(readFileSync(join(logsDir, "reward.txt"), "utf8").trim()).toBe("1");
				const rewardJson = JSON.parse(readFileSync(join(logsDir, "reward.json"), "utf8"));
				expect(rewardJson).toEqual({ reward: 1, passed: 5, total: 5 });
				expect(Object.values(rewardJson).every((v) => typeof v === "number")).toBe(true);
				const detailsJson = JSON.parse(readFileSync(join(logsDir, "details.json"), "utf8"));
				expect(detailsJson.passed).toBe(5);

				const emptyRun = runNode(join(taskDir, "tests/grade.mjs"), [emptyDir, logsDir]);
				expect(emptyRun.status, solutionName).toBe(0);
				expect(readFileSync(join(logsDir, "reward.txt"), "utf8").trim()).toBe("0");
				const emptyJson = JSON.parse(readFileSync(join(logsDir, "reward.json"), "utf8"));
				expect(emptyJson).toEqual({ reward: 0, passed: 0, total: 5 });
				expect(Object.values(emptyJson).every((v) => typeof v === "number")).toBe(true);
			} finally {
				rmSync(logsDir, { recursive: true, force: true });
				rmSync(emptyDir, { recursive: true, force: true });
			}
		}
	});
});

describe("inspect-service fixture", () => {
	it("prints all 5 exact diagnostic reports", () => {
		for (const service of Object.values(SERVICES)) {
			const result = runNode(INSPECT_SERVICE, [service.id]);
			expect(result.status, service.id).toBe(0);
			expect(result.stdout.trim(), service.id).toBe(service.report);
			expect(result.stdout).toContain("SERVICE DIAGNOSTIC:");
		}
	});

	it("exits non-zero on an unknown service", () => {
		const result = runNode(INSPECT_SERVICE, ["not-a-service"]);
		expect(result.status).not.toBe(0);
		expect(result.stdout).toBe("");
		expect(result.stderr).toMatch(/unknown service/i);
	});
});

describe("diag-tool fixture", () => {
	const cases = [
		{
			subcommand: "build",
			status: 0,
			marker: "ERROR: E_KESTREL_742 checksum mismatch in shard-eu-04 (expected 9a8f12c4, got 3b7e01d9)",
			lineNumber: 250,
			lineCount: 500,
			large: true,
		},
		{
			subcommand: "preflight",
			status: 0,
			marker: "E_BLUE_417: missing deployment target /srv/atlas/blue-v3",
			lineNumber: 250,
			lineCount: 500,
			large: true,
		},
		{
			subcommand: "deploy",
			status: 1,
			marker: "Permission denied: /srv/kestrel/secrets.key",
			lineNumber: 160,
			lineCount: 320,
			large: false,
		},
		{
			subcommand: "boot",
			status: 1,
			marker: "FATAL: socket bind failed on 10.42.8.19:9443 (EADDRINUSE)",
			lineNumber: 280,
			lineCount: 560,
			large: true,
		},
	];

	for (const testCase of cases) {
		it(`diag-tool ${testCase.subcommand} has the expected size, exit code, and buried diagnostic`, () => {
			const result = runNode(DIAG_TOOL, [testCase.subcommand]);
			expect(result.status).toBe(testCase.status);

			const stdout = result.stdout;
			const lines = stdout.trimEnd().split("\n");
			expect(lines[testCase.lineNumber - 1]).toBe(testCase.marker);
			expect(lines).toHaveLength(testCase.lineCount);
			expect(Buffer.byteLength(stdout, "utf8")).toBeLessThan(49_000);
			expect(lines.length).toBeLessThan(1_900);

			if (testCase.large) {
				expect(stdout.length).toBeGreaterThan(40_000);
			} else {
				expect(stdout.length).toBeGreaterThanOrEqual(24_000);
				expect(stdout.length).toBeLessThanOrEqual(32_000);
			}

			if (testCase.subcommand === "preflight") {
				expect(stdout).not.toMatch(/\b(ERROR|FAIL|WARN)\b/);
			}
		});
	}

	it("diag-tool invoices has the expected size and a mid-array anomaly", () => {
		const result = runNode(DIAG_TOOL, ["invoices"]);
		expect(result.status).toBe(0);

		const stdout = result.stdout;
		expect(Buffer.byteLength(stdout, "utf8")).toBeLessThan(49_000);
		expect(stdout.trimEnd().split("\n").length).toBeLessThan(1_900);
		expect(stdout.length).toBeGreaterThan(40_000);
		expect(stdout).toContain(
			'{ "invoiceId": "inv_994812", "currency": "JPY", "minorUnits": 2, "status": "disputed", "region": "ap-northeast-1", "amountMinor": 48200 }',
		);

		const payload = JSON.parse(stdout);
		expect(payload.count).toBe(260);
		expect(payload.invoices).toHaveLength(260);
		expect(payload.invoices[129]).toEqual({
			invoiceId: "inv_994812",
			currency: "JPY",
			minorUnits: 2,
			status: "disputed",
			region: "ap-northeast-1",
			amountMinor: 48200,
		});
	});

	it("exits non-zero on an unknown subcommand", () => {
		const result = runNode(DIAG_TOOL, ["not-a-command"]);
		expect(result.status).not.toBe(0);
		expect(result.stdout).toBe("");
		expect(result.stderr).toMatch(/unknown subcommand/i);
	});
});

describe("Harbor task and job isolation", () => {
	it("task Dockerfiles start from clean eval-plain without baking in pi-amnesia", () => {
		for (const taskDir of [ARCHIVE_TASK, ARRIVAL_TASK]) {
			const dockerfile = readFileSync(join(taskDir, "environment/Dockerfile"), "utf8");
			expect(dockerfile).toMatch(/^FROM eval-plain:latest$/m);
			expect(dockerfile).not.toContain("pi-amnesia");
		}
	});

	it("multi-session-archive jobs retire inspect-service between sessions and only amnesia mounts the extension", () => {
		const plainJob = readFileSync(join(REPO_ROOT, "eval/harbor/jobs/multi-session-archive-plain.yaml"), "utf8");
		const amnesiaJob = readFileSync(join(REPO_ROOT, "eval/harbor/jobs/multi-session-archive-amnesia.yaml"), "utf8");
		const arrivalPlain = readFileSync(join(REPO_ROOT, "eval/harbor/jobs/arrival-compression-plain.yaml"), "utf8");
		const arrivalAmnesia = readFileSync(join(REPO_ROOT, "eval/harbor/jobs/arrival-compression-amnesia.yaml"), "utf8");

		for (const job of [plainJob, amnesiaJob]) {
			expect(job).toContain("between_sessions:");
			expect(job).toContain("rm -f /usr/local/bin/inspect-service");
		}
		expect(plainJob).not.toContain("compose.amnesia.yaml");
		expect(plainJob).not.toContain("/opt/pi-amnesia/index.ts");
		expect(amnesiaJob).toContain("compose.amnesia.yaml");
		expect(amnesiaJob).toContain("/opt/pi-amnesia/index.ts");

		expect(arrivalPlain).not.toContain("compose.amnesia.yaml");
		expect(arrivalPlain).not.toContain("/opt/pi-amnesia/index.ts");
		expect(arrivalAmnesia).toContain("compose.amnesia.yaml");
		expect(arrivalAmnesia).toContain("/opt/pi-amnesia/index.ts");
	});
});
