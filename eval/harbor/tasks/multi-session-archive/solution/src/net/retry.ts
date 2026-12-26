export const RETRY_POLICY = {
	baseDelayMs: 250,
	maxDelayMs: 6000,
	maxAttempts: 4,
} as const;

export function shouldRetryStatus(status: number): boolean {
	if (status === 422) return false;
	return status === 429 || (status >= 500 && status < 600);
}
