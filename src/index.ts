import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { setAgentLog } from "./agents/log.js";
import { registerStatusCommand } from "./commands/status.js";
import { registerViewCommand } from "./commands/view.js";
import { debugLog } from "./debug-log.js";
import { Store } from "./guard/store.js";
import { registerArrivalCompressionHook } from "./hooks/arrival-compression-hook.js";
import { registerCompactionHook } from "./hooks/compaction-hook.js";
import { maybeTriggerCompaction, registerCompactionTrigger } from "./hooks/compaction-trigger.js";
import { registerConsolidationTrigger } from "./hooks/consolidation-trigger.js";
import { registerGuardHook } from "./hooks/guard-hook.js";
import { registerMemoryPressureHook } from "./hooks/memory-pressure-hook.js";
import { registerWorkingContextHook } from "./hooks/working-context-hook.js";
import { Runtime } from "./runtime.js";
import { registerArchiveTools } from "./tools/archive.js";
import { registerRecallTool } from "./tools/recall.js";
import { registerWorkingContextTool } from "./tools/working-context.js";

/**
 * pi-amnesia, as MemGPT's tiers:
 *   - working context: persistent system-prompt blocks (`project`, `user`, `task`, model-only `notes`)
 *     plus recent turns and compressed tool output;
 *   - arrival compression: stores an outgoing view alongside the original tool output;
 *   - recall storage: the session file, searched and retrieved through `recall`;
 *   - consolidation: the observer, reflector with observation pruning, and background working-context curator;
 *   - compaction: drops old turns once the covered context reaches the configured threshold;
 *   - request guard: a per-request safety net for provider size limits (off unless configured).
 */
export default function piAmnesia(pi: ExtensionAPI) {
	setAgentLog(debugLog);
	const runtime = new Runtime();
	const guardStore = new Store();

	registerConsolidationTrigger(pi, runtime, {
		afterIdleConsolidation: (ctx) =>
			maybeTriggerCompaction(runtime, ctx as Parameters<typeof maybeTriggerCompaction>[1]),
	});
	registerCompactionTrigger(pi, runtime);
	registerCompactionHook(pi, runtime);
	registerArrivalCompressionHook(pi, runtime, guardStore);
	registerGuardHook(pi, runtime, guardStore);
	registerWorkingContextHook(pi);
	registerMemoryPressureHook(pi, runtime);

	registerStatusCommand(pi, runtime);
	registerViewCommand(pi, runtime);
	registerRecallTool(pi, guardStore);
	registerArchiveTools(pi);
	registerWorkingContextTool(pi);
}
