export function computeSettlementNet(grossMinor, feeBps) {
	if (!Number.isInteger(grossMinor) || grossMinor < 0) {
		throw new RangeError("grossMinor must be a non-negative integer");
	}
	const fee = Math.round((grossMinor * feeBps) / 10_000);
	return { grossMinor, feeMinor: fee, netMinor: grossMinor - fee };
}
