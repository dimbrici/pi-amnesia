import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { dropSignedThinkingAfterMarkers } from "../guard/after-edits.js";
import { guard as untypedGuard, requestSize } from "../guard/guard.js";
import type { Store } from "../guard/store.js";
import type { Runtime } from "../runtime.js";

type GuardResult<T> = { messages: T[]; mode: "turn" | "reuse" | "emergency" | "over" | "none" | "off" };
/** Typed view of the ported (untyped) guard. */
const guard = untypedGuard as unknown as <T>(messages: T[], options: { target: number; store: Store }) => GuardResult<T>;

function logGuard(line: string): void {
	try {
		const dir = join(getAgentDir(), "pi-amnesia");
		mkdirSync(dir, { recursive: true });
		appendFileSync(join(dir, "guard.log"), `${new Date().toISOString()} pid=${process.pid} cwd=${process.cwd()} ${line}\n`);
	} catch {}
}

/**
 * The request-time layer, run before every provider call. Eviction keeps the session small
 * between runs; this covers what eviction cannot: one long run that outgrows a provider's body
 * limit before it settles. It rewrites only the outgoing copy (the context guard from
 * yet-another-harness), and first removes signed thinking that persisted eviction markers made
 * stale. With guardTargetChars at 0 only the thinking step runs.
 */
export function registerGuardHook(pi: ExtensionAPI, runtime: Runtime, store: Store): void {
	pi.on("context", (event, ctx) => {
		runtime.ensureConfig(ctx.cwd);
		const incoming = event.messages;
		const cleaned = dropSignedThinkingAfterMarkers(incoming);
		const target = runtime.config.guardTargetChars;
		if (!(target > 0)) return cleaned === incoming ? undefined : { messages: cleaned };

		const { messages, mode } = guard(cleaned, { target, store });
		const unchanged = messages === cleaned;
		// "over": still above the hard limit after the emergency cut, sent as it is. Logged even when nothing changed.
		if (!unchanged || mode === "over") {
			const size = requestSize(cleaned);
			logGuard(`${unchanged ? `over ${size} chars (nothing cuttable)` : `trimmed ${size} -> ${requestSize(messages)} chars`} retrievals=${store.retrievals} mode=${mode}`);
		}
		return messages === incoming ? undefined : { messages };
	});
}
