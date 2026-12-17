import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { DEFAULTS } from "../src/config.js";
import { stripPreCompactionPressureWarnings } from "../src/hooks/memory-pressure-hook.js";
import piAmnesia from "../src/index.js";
import { Runtime } from "../src/runtime.js";
import { serializeSourceAddressedBranchEntries } from "../src/serialize.js";
import { type Entry, isSourceEntry } from "../src/session-ledger/index.js";
import { searchRecallText } from "../src/tools/recall-text.js";

const WARNING = "amnesia.compaction.pressure";

function prepare(
	config = {},
	model?: { contextWindow: number },
	autoCompaction = false,
	activeTools: string[] = ["working_context"],
) {
	const session = SessionManager.inMemory(process.cwd());
	type Handler = (
		event: { systemPromptOptions: { sections: Record<string, string> } },
		context: unknown,
	) => { message?: { customType: string; content: string; display: boolean } } | undefined;
	const callbacks: Handler[] = [];
	const pi = {
		on(name: string, callback: Handler) {
			if (name === "before_agent_start") callbacks.push(callback);
		},
		registerCommand: vi.fn(),
		registerTool: vi.fn(),
		getActiveTools: () => activeTools,
	};
	piAmnesia(pi as unknown as ExtensionAPI);
	function startRun() {
		const spy = vi.spyOn(Runtime.prototype, "ensureConfig").mockImplementation(function (this: Runtime) {
			this.config = { ...DEFAULTS, compactAfterTokens: 100, piAutoCompactionEnabled: autoCompaction, ...config };
		});
		try {
			for (const callback of callbacks) {
				const result = callback(
					{ systemPromptOptions: { sections: {} } },
					{ cwd: process.cwd(), model, sessionManager: session },
				);
				const message = result?.message;
				if (message?.customType === WARNING) {
					session.appendCustomMessageEntry(message.customType, message.content, message.display);
					return message.content;
				}
			}
		} finally {
			spy.mockRestore();
		}
	}
	function user(chars: number) {
		return session.appendMessage({ role: "user", content: [{ type: "text", text: "x".repeat(chars) }], timestamp: 1 });
	}
	return { session, startRun, user };
}

it("warns once per compaction cycle, strips retained pre-compaction warnings, and rearms after compaction", () => {
	const { session, startRun, user } = prepare();
	const first = user(292);
	expect(startRun()).toBeUndefined();
	user(8);
	expect(startRun()).toContain("compaction is approaching");
	expect(startRun()).toBeUndefined();

	// Even when compaction retains the turn containing the earlier warning (firstKeptEntryId <= warning),
	// outgoing context strips the stale pre-compaction warning and the hook rearms for the new cycle.
	session.appendCompaction("Previous context", first, 100);
	const branchAfterCut = session.getBranch() as Entry[];
	const projectedMessages = session.buildSessionProjection().messages as Array<{
		role?: unknown;
		customType?: unknown;
	}>;
	expect(projectedMessages.some((m) => m.role === "custom" && m.customType === WARNING)).toBe(true);
	const stripped = stripPreCompactionPressureWarnings(projectedMessages, branchAfterCut);
	expect(stripped.some((m) => m.role === "custom" && m.customType === WARNING)).toBe(false);

	// The new cycle warns again once post-compaction progress crosses the threshold, then dedupes.
	expect(startRun()).toContain("compaction is approaching");
	expect(startRun()).toBeUndefined();

	// Stripping still preserves the new post-compaction warning while dropping only the stale pre-cut one.
	const branchWithNewWarning = session.getBranch() as Entry[];
	const projectedWithBoth = session.buildSessionProjection().messages as Array<{
		role?: unknown;
		customType?: unknown;
	}>;
	const strippedWithNew = stripPreCompactionPressureWarnings(projectedWithBoth, branchWithNewWarning);
	expect(strippedWithNew.filter((m) => m.role === "custom" && m.customType === WARNING)).toHaveLength(1);
});

it("uses the configured fraction of the resolved ratio-mode threshold", () => {
	const { startRun, user } = prepare(
		{ compactAfterTokensMode: "ratio", compactAfterTokensRatio: 0.5, memoryPressureRatio: 0.5 },
		{ contextWindow: 200 },
	);
	user(200);
	expect(startRun()).toContain("compaction is approaching");
});

it.each([{ memoryPressureRatio: 0 }, { passive: true }])("leaves disabled warnings out of context (%o)", (settings) => {
	const { startRun, user } = prepare(settings);
	user(400);
	expect(startRun()).toBeUndefined();
});

it("waits for observation coverage when Pi's automatic compaction is enabled", () => {
	const { session, startRun, user } = prepare({}, undefined, true);
	const id = user(400);
	expect(startRun()).toBeUndefined();
	session.appendCustomEntry("amnesia.observations.recorded", {
		coversUpToId: id,
		observations: [
			{
				id: "aaaaabbbbbcc",
				content: "Prior context",
				timestamp: "2026-12-17 01:00",
				relevance: "high",
				sourceEntryIds: [id],
				tokenCount: 4,
			},
		],
	});
	expect(startRun()).toContain("compaction is approaching");
});

it("mentions working_context only when that tool is active", () => {
	const enabled = prepare({}, undefined, false, ["working_context"]);
	const disabled = prepare({}, undefined, false, []);
	enabled.user(400);
	disabled.user(400);
	expect(enabled.startRun()).toContain("use working_context");
	const withoutTool = disabled.startRun();
	expect(withoutTool).toContain("compaction is approaching");
	expect(withoutTool).not.toContain("working_context");
});

it("excludes amnesia pressure warnings from source counts, observer serialization, and recall search", () => {
	const { session, startRun, user } = prepare();
	user(400);
	expect(startRun()).toContain("compaction is approaching");

	const branch = session.getBranch() as Entry[];
	const warningEntry = branch.find((entry) => entry.type === "custom_message" && entry.customType === WARNING);
	expect(warningEntry).toBeDefined();
	expect(isSourceEntry(warningEntry as Entry)).toBe(false);

	const serialized = serializeSourceAddressedBranchEntries(branch);
	expect(serialized.text).not.toContain("compaction is approaching");
	expect(serialized.sourceEntryIds).not.toContain(warningEntry?.id);

	expect(searchRecallText("compaction is approaching", branch)).toBe("recall: no matching text on the current branch");
});
