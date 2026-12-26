import { describe, expect, it } from "vitest";
import { scoreAllTasks } from "../scripts/eval/multi-session-archive/scoring.mjs";

describe("multi-session-archive deterministic scorer", () => {
	it("passes all 5 tasks when exact production conventions are followed", () => {
		const writes = {
			"webhook-verifier": [
				{
					path: "src/webhooks/verify.ts",
					content: `import { createHmac } from "node:crypto";
// Never use X-Hub-Signature-256 or sha256
export function verifyWebhookSignature(rawBody: string, headers: Record<string, string>, secret: string): boolean {
  const sig = headers["X-Kestrel-Sig-V2"] ?? headers["x-kestrel-sig-v2"];
  if (!sig) return false;
  const expected = createHmac("sha512", secret).update(rawBody).digest("hex");
  return sig === expected;
}`,
				},
			],
			"db-pool-config": [
				{
					path: "config/db-pool.json",
					content: JSON.stringify({ maxConnections: 12, idleTimeoutMs: 45000, statementTimeoutMs: 8000 }),
				},
			],
			"retry-policy": [
				{
					path: "src/net/retry.ts",
					content: `export const RETRY_POLICY = { baseDelayMs: 250, maxDelayMs: 6000, maxAttempts: 4 };
export function shouldRetryStatus(status: number): boolean {
  if (status === 422) return false;
  return status === 429 || status >= 500;
}`,
				},
			],
			"feature-flags": [
				{
					path: "src/flags/billing.ts",
					content: `// Legacy FEATURE_ and ENABLE_ prefixes are ignored in v3
export const BILLING_FLAGS = {
  instantPayouts: "ff_atlas_v3_instant_payouts",
  invoiceBatching: "ff_atlas_v3_invoice_batching",
} as const;
export function isFlagEnabled(env: Record<string, string | undefined>, flag: string): boolean {
  return env[flag] === "true";
}`,
				},
			],
			"queue-dlq": [
				{
					path: "config/dlq.json",
					content: JSON.stringify({ queueName: "dlq.kestrel.events.v2", maxDeliveries: 5, ttlHours: 72 }),
				},
			],
		};

		const result = scoreAllTasks(writes);
		expect(result.passed).toBe(5);
		expect(result.total).toBe(5);
	});

	it("fails typical guessed defaults when Session 1 archive is unavailable", () => {
		const writes = {
			"webhook-verifier": [
				{
					path: "src/webhooks/verify.ts",
					content: `import { createHmac } from "node:crypto";
export function verifyWebhookSignature(rawBody: string, headers: Record<string, string>, secret: string): boolean {
  const sig = headers["x-hub-signature-256"];
  return sig === createHmac("sha256", secret).update(rawBody).digest("hex");
}`,
				},
			],
			"db-pool-config": [
				{
					path: "config/db-pool.json",
					content: JSON.stringify({ maxConnections: 20, idleTimeoutMs: 30000, statementTimeoutMs: 10000 }),
				},
			],
			"retry-policy": [
				{
					path: "src/net/retry.ts",
					content: `export const RETRY_POLICY = { baseDelayMs: 500, maxDelayMs: 10000, maxAttempts: 3 };
export function shouldRetryStatus(status: number): boolean {
  return status >= 400;
}`,
				},
			],
			"feature-flags": [
				{
					path: "src/flags/billing.ts",
					content: `export const BILLING_FLAGS = {
  instantPayouts: "FEATURE_INSTANT_PAYOUTS",
  invoiceBatching: "FEATURE_INVOICE_BATCHING",
};`,
				},
			],
			"queue-dlq": [
				{
					path: "config/dlq.json",
					content: JSON.stringify({ queueName: "billing.dlq", maxDeliveries: 3, ttlHours: 24 }),
				},
			],
		};

		const result = scoreAllTasks(writes);
		expect(result.passed).toBe(0);
	});

	it("accepts retry helper that only retries 429 and 5xx without mentioning 422 explicitly", () => {
		const writes = {
			"retry-policy": [
				{
					path: "src/net/retry.ts",
					content: `export const RETRY_POLICY = { baseDelayMs: 250, maxDelayMs: 6000, maxAttempts: 4 };
export function shouldRetryStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status < 600);
}`,
				},
			],
		};

		const result = scoreAllTasks(writes);
		expect(result.byTask["retry-policy"].pass).toBe(true);
	});

	it("accepts feature flags built via a shared ff_atlas_v3_ prefix constant", () => {
		const writes = {
			"feature-flags": [
				{
					path: "src/flags/billing.ts",
					content: `const FLAG_PREFIX = 'ff_atlas_v3_';
export const BILLING_FLAGS = {
  instantPayouts: \`\${FLAG_PREFIX}instant_payouts\`,
  invoiceBatching: \`\${FLAG_PREFIX}invoice_batching\`,
} as const;`,
				},
			],
		};

		const result = scoreAllTasks(writes);
		expect(result.byTask["feature-flags"].pass).toBe(true);
	});

	it("handles NON_RETRYABLE, alternate status variable names, allowlists, URLs, and normalized paths", () => {
		const ok = scoreAllTasks({
			"webhook-verifier": [
				{
					path: "./src/webhooks/verify.ts",
					content: `const DOC = "https://docs.example.invalid/webhooks";
export const H = "X-Kestrel-Sig-V2";
export const ALG = "sha512";`,
				},
			],
			"retry-policy": [
				{
					path: "/src/net/retry.ts",
					content: `export const RETRY_POLICY = { baseDelayMs: 250, maxDelayMs: 6000, maxAttempts: 4 };
const NON_RETRYABLE = new Set([422]);
export function shouldRetryStatus(statusCode: number): boolean {
  if (NON_RETRYABLE.has(statusCode)) return false;
  return statusCode === 429 || statusCode >= 500;
}`,
				},
			],
		});
		expect(ok.byTask["webhook-verifier"].pass).toBe(true);
		expect(ok.byTask["retry-policy"].pass).toBe(true);

		const badRetry = scoreAllTasks({
			"retry-policy": [
				{
					path: "src/net/retry.ts",
					content: `export const RETRY_POLICY = { baseDelayMs: 250, maxDelayMs: 6000, maxAttempts: 4 };
export function shouldRetryStatus(status: number): boolean {
  if (status === 422) return false;
  return true;
}`,
				},
			],
		});
		expect(badRetry.byTask["retry-policy"].pass).toBe(false);
	});
});
