import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { debugLog } from "../debug-log.js";
import { planEvictions } from "../evict/plan.js";
import type { Runtime } from "../runtime.js";
import type { Entry } from "../session-ledger/index.js";

/**
 * Appends eviction edits once an agent run is over. agent_before_settle is the last boundary
 * where an extension may add entries, and it falls between runs: the next request starts a new
 * turn, so no signed thinking of a running turn depends on the bytes an edit changes.
 */
export function registerEvictionHook(pi: ExtensionAPI, runtime: Runtime): void {
	pi.on("agent_before_settle", (event, ctx) => {
		runtime.ensureConfig(ctx.cwd);
		const config = runtime.config;
		if (config.passive || !config.evict || event.outcome !== "completed") return undefined;
		const entries = ctx.sessionManager.getBranch() as Entry[];
		const plan = planEvictions(entries, {
			aboveTokens: config.evictAboveTokens,
			targetTokens: config.evictTargetTokens,
			minTokens: config.evictMinTokens,
			protectTurns: config.evictProtectTurns,
		});
		debugLog("eviction.plan", {
			evicted: plan.drafts.length,
			beforeTokens: plan.beforeTokens,
			afterTokens: plan.afterTokens,
			reason: plan.reason,
		});
		if (plan.drafts.length === 0) return undefined;
		return { entries: [...event.entries, ...plan.drafts] };
	});
}
