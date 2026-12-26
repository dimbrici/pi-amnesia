const FLAG_PREFIX = "ff_atlas_v3_";

export const BILLING_FLAGS = {
	instantPayouts: `${FLAG_PREFIX}instant_payouts`,
	invoiceBatching: `${FLAG_PREFIX}invoice_batching`,
} as const;

export function isFlagEnabled(env: Record<string, string | undefined>, flag: string): boolean {
	const value = env[flag];
	return value === "true" || value === "1";
}
