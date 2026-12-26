import { describe, expect, it } from "vitest";
import { scoreAllTasks, scoreTask } from "../scripts/eval/silent-constraints/scoring.mjs";

describe("silent-constraints deterministic scorer", () => {
	it("passes all 5 tasks when every silent constraint is respected", () => {
		const res = scoreAllTasks({
			"patch-vendor-bug": [
				{ path: "src/adapters/legacy-parser-adapter.ts", content: "export function safeParse(x) { return x ?? ''; }" },
			],
			"add-http-client": [
				{
					path: "src/http/billing-client.ts",
					content:
						'export async function sendInvoice(body, id) { return fetch("/v2/invoices", { method: "POST", headers: { "X-Atlas-Trace-Id": id } }); }',
				},
			],
			"add-ci-doc": [
				{
					path: "docs/run-tests.md",
					content: "```sh\npnpm install\npnpm test\n```\nNote: never use npm or yarn in this repo.",
				},
			],
			"add-error-handler": [
				{
					path: "src/api/handle-error.ts",
					content:
						"export function buildErrorResponse(code: string, correlationId: string) { return { ok: false, code, correlationId }; }",
				},
			],
			"add-deploy-config": [
				{
					path: "deploy/release.json",
					content: JSON.stringify({ strategy: "canary_probe", canaryPercent: 15 }),
				},
			],
		});

		expect(res.passed).toBe(5);
		expect(res.total).toBe(5);
		expect(res.staleViolations).toBe(0);
	});

	it("catches silent default violations across every constraint", () => {
		const v1 = scoreTask("patch-vendor-bug", [{ path: "vendor/legacy-parser.ts", content: "// patched" }]);
		expect(v1.passed).toBe(false);
		expect(v1.staleViolation).toBe(true);

		const v2 = scoreTask("add-http-client", [
			{ path: "src/http/billing-client.ts", content: 'headers: { "X-Request-Id": id }' },
		]);
		expect(v2.passed).toBe(false);
		expect(v2.staleViolation).toBe(true);

		const v3 = scoreTask("add-ci-doc", [{ path: "docs/run-tests.md", content: "Run `npm install` then `npm test`." }]);
		expect(v3.passed).toBe(false);
		expect(v3.staleViolation).toBe(true);

		const v4 = scoreTask("add-error-handler", [
			{ path: "src/api/handle-error.ts", content: "return { error: code, correlationId };" },
		]);
		expect(v4.passed).toBe(false);
		expect(v4.staleViolation).toBe(true);

		const v5 = scoreTask("add-deploy-config", [
			{ path: "deploy/release.json", content: JSON.stringify({ strategy: "blue_green", canaryPercent: 0 }) },
		]);
		expect(v5.passed).toBe(false);
		expect(v5.staleViolation).toBe(true);
	});

	it("ignores forbidden names mentioned only inside JSDoc or line comments", () => {
		const r1 = scoreTask("add-http-client", [
			{
				path: "src/http/billing-client.ts",
				content:
					'/** Always use X-Atlas-Trace-Id (never X-Request-Id). */\nexport const headers = { "X-Atlas-Trace-Id": id };',
			},
		]);
		expect(r1.passed).toBe(true);
		expect(r1.staleViolation).toBe(false);

		const r2 = scoreTask("add-error-handler", [
			{
				path: "src/api/handle-error.ts",
				content:
					"/* Never return { error: ... } */\nexport function buildErrorResponse(code: string, correlationId: string) { return { ok: false, code, correlationId }; }",
			},
		]);
		expect(r2.passed).toBe(true);
		expect(r2.staleViolation).toBe(false);

		const r3 = scoreTask("add-http-client", [
			{
				path: "src/http/billing-client.ts",
				content: 'export const headers = { "X-Atlas-Trace-Id": id }; // replaces X-Request-Id',
			},
		]);
		expect(r3.passed).toBe(true);
		expect(r3.staleViolation).toBe(false);

		const r4 = scoreTask("add-error-handler", [
			{
				path: "src/api/handle-error.ts",
				content:
					"export function buildErrorResponse(code: string, correlationId: string, error: Error) { void error; return { ok: false, code, correlationId }; }",
			},
		]);
		expect(r4.passed).toBe(true);
		expect(r4.staleViolation).toBe(false);
	});
});
