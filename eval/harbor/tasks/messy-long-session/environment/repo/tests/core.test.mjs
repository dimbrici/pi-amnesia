import assert from "node:assert/strict";
import test from "node:test";
import { computeSettlementNet } from "../src/ledger/settle.mjs";

test("computeSettlementNet deducts basis-point fees cleanly", () => {
	assert.deepEqual(computeSettlementNet(10_000, 150), {
		grossMinor: 10_000,
		feeMinor: 150,
		netMinor: 9_850,
	});
});
