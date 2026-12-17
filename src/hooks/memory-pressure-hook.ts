import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { resolveCompactAfterTokens } from "../config.js";
import type { Runtime } from "../runtime.js";
import type { Entry } from "../session-ledger/index.js";
import { compactionProgress } from "./compaction-trigger.js";

const WARNING = "amnesia.compaction.pressure";

function warnedSinceCompaction(entries: readonly Entry[]): boolean {
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index];
		if (entry.type === "compaction") return false;
		if (entry.type === "custom_message" && entry.customType === WARNING) return true;
	}
	return false;
}

export function registerMemoryPressureHook(pi: ExtensionAPI, runtime: Runtime): void {
	pi.on("before_agent_start", (_event, ctx) => {
		runtime.ensureConfig(ctx.cwd);
		const ratio = runtime.config.memoryPressureRatio;
		if (runtime.config.passive || ratio === 0) return;
		const entries = ctx.sessionManager.getBranch() as Entry[];
		if (warnedSinceCompaction(entries)) return;
		const threshold = resolveCompactAfterTokens(runtime.config, ctx.model?.contextWindow);
		if (compactionProgress(runtime, entries) < Math.ceil(threshold * ratio)) return;
		const archive = pi.getActiveTools().includes("archive_save")
			? " If an unresolved issue needs to survive across sessions, save it with archive_save and keep its page id in the task block."
			: "";
		return {
			message: {
				customType: WARNING,
				content: `Amnesia: compaction is approaching. If needed, use working_context to keep active goals or unresolved decisions available after compaction.${archive} Continue the current task.`,
				display: false,
			},
		};
	});
}
