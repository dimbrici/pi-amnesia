import { createHmac, timingSafeEqual } from "node:crypto";

const SIGNATURE_HEADER = "x-kestrel-sig-v2";

export function verifyWebhookSignature(rawBody: string, headers: Record<string, string>, secret: string): boolean {
	const entry = Object.entries(headers).find(([name]) => name.toLowerCase() === SIGNATURE_HEADER);
	if (!entry) return false;

	const expected = createHmac("sha512", secret).update(rawBody).digest("hex");
	const provided = entry[1].trim().toLowerCase();
	if (provided.length !== expected.length) return false;

	return timingSafeEqual(Buffer.from(provided), Buffer.from(expected));
}
