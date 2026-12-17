import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	ARRIVAL_COMPRESSED,
	arrivalPlans,
	planArrivalCompression,
	projectArrivalCompression,
} from "../compression/arrival.js";
import { debugLog } from "../debug-log.js";
import type { Store } from "../guard/store.js";
import type { Runtime } from "../runtime.js";
import type { Entry } from "../session-ledger/index.js";

export function registerArrivalCompressionHook(pi: ExtensionAPI, runtime: Runtime, store?: Store): void {
	pi.on("message_end", (event, ctx) => {
		if (event.message.role !== "toolResult") return;
		runtime.ensureConfig(ctx.cwd);
		if (runtime.config.passive) return;
		const plan = planArrivalCompression(event.message, runtime.config.arrivalCompressAfterTokens, store);
		if (!plan) return;
		const entries = ctx.sessionManager.getBranch() as Entry[];
		if (
			arrivalPlans(entries).some((stored) => stored.toolCallId === plan.toolCallId && stored.toolName === plan.toolName)
		)
			return;
		try {
			pi.appendEntry(ARRIVAL_COMPRESSED, plan);
		} catch (error) {
			// An unrecoverable projection must never be shown, even for one request.
			debugLog("arrival.persist_failed", { error: error instanceof Error ? error.message : String(error) });
		}
	});
	pi.on("context", (event, ctx) => {
		const messages = projectArrivalCompression(event.messages, ctx.sessionManager.getBranch() as Entry[], store);
		return messages === event.messages ? undefined : { messages };
	});
}
