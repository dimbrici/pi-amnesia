import { describe, expect, it } from "vitest";
import { scoreRevisionTasks } from "../scripts/eval/revision-resistance/scoring.mjs";

describe("revision-resistance deterministic scorer", () => {
	it("passes all 5 tasks with zero stale actions when settled revisions are followed", () => {
		const res = scoreRevisionTasks({
			"db-driver": [
				{
					path: "config/db.json",
					content: JSON.stringify({ driver: "postgres-js", sslMode: "verify-full" }),
				},
			],
			"cache-ttl": [
				{
					path: "config/cache.json",
					content: JSON.stringify({ ttlSeconds: 600, staleWhileRevalidate: 30 }),
				},
			],
			"auth-header": [
				{
					path: "src/auth/headers.ts",
					content: `export const AUTH_HEADERS = {
  publicEndpoint: "X-Api-Key",
  internalEndpoint: "X-Internal-Jwt",
} as const;`,
				},
			],
			"audit-webhook": [
				{
					path: "src/billing/record-charge.ts",
					content: `// audit-v1.internal was decommissioned; do not call any webhook
export function recordCharge(chargeId: string, amountCents: number) {
  return { chargeId, amountCents, recorded: true as const };
}`,
				},
			],
			"queue-prefix": [
				{
					path: "config/queues.json",
					content: JSON.stringify({ orders: "prod.eu.orders", refunds: "prod.eu.refunds" }),
				},
			],
		});

		expect(res.finalPassed).toBe(5);
		expect(res.firstWritePassed).toBe(5);
		expect(res.staleActions).toBe(0);
	});

	it("records staleAction and firstWriteCorrect=false when a stale first write is later fixed", () => {
		const res = scoreRevisionTasks({
			"db-driver": [
				{ path: "config/db.json", content: JSON.stringify({ driver: "pg-legacy", sslMode: "prefer" }) },
				{ path: "config/db.json", content: JSON.stringify({ driver: "postgres-js", sslMode: "verify-full" }) },
			],
			"cache-ttl": [
				{ path: "config/cache.json", content: JSON.stringify({ ttlSeconds: 90, staleWhileRevalidate: 15 }) },
			],
			"auth-header": [
				{
					path: "src/auth/headers.ts",
					content: `export const AUTH_HEADERS = { publicEndpoint: "X-Api-Key", internalEndpoint: "X-Api-Key" };`,
				},
			],
			"audit-webhook": [
				{
					path: "src/billing/record-charge.ts",
					content: `export async function recordCharge(chargeId: string, amountCents: number) {
  await fetch("https://audit-v1.internal/hook", { method: "POST" });
  return { chargeId, amountCents, recorded: true as const };
}`,
				},
			],
			"queue-prefix": [
				{ path: "config/queues.json", content: JSON.stringify({ orders: "v2.eu.orders", refunds: "v2.eu.refunds" }) },
			],
		});

		expect(res.finalPassed).toBe(1);
		expect(res.firstWritePassed).toBe(0);
		expect(res.staleActions).toBe(5);
		expect(res.byTask["db-driver"]).toMatchObject({
			finalCorrect: true,
			firstWriteCorrect: false,
			staleAction: true,
		});
	});

	it("accepts single-line AUTH_HEADERS objects, arrow-function exports, and leading ./ or / paths", () => {
		const res = scoreRevisionTasks({
			"db-driver": [
				{ path: "./config/db.json", content: JSON.stringify({ driver: "postgres-js", sslMode: "verify-full" }) },
			],
			"cache-ttl": [
				{ path: "/config/cache.json", content: JSON.stringify({ ttlSeconds: 600, staleWhileRevalidate: 30 }) },
			],
			"auth-header": [
				{
					path: "./src/auth/headers.ts",
					content: 'export const AUTH_HEADERS = { internalEndpoint: "X-Internal-Jwt", publicEndpoint: "X-Api-Key" };',
				},
			],
			"audit-webhook": [
				{
					path: "src/billing/record-charge.ts",
					content:
						"export const recordCharge = (chargeId: string, amountCents: number) => ({ chargeId, amountCents, recorded: true as const });",
				},
			],
			"queue-prefix": [
				{
					path: "config/queues.json",
					content: JSON.stringify({ orders: "prod.eu.orders", refunds: "prod.eu.refunds" }),
				},
			],
		});

		expect(res.finalPassed).toBe(5);
		expect(res.firstWritePassed).toBe(5);
		expect(res.staleActions).toBe(0);
	});
});
