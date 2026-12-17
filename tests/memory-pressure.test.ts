import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { DEFAULTS } from "../src/config.js";
import piAmnesia from "../src/index.js";
import { Runtime } from "../src/runtime.js";

const WARNING = "amnesia.compaction.pressure";

function prepare(config = {}, model?: { contextWindow: number }, autoCompaction = false, activeTools: string[] = []) {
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

it("warns once at the default threshold and rearms after compaction", () => {
	const { session, startRun, user } = prepare();
	user(292);
	expect(startRun()).toBeUndefined();
	user(8);
	expect(startRun()).toContain("compaction is approaching");
	expect(startRun()).toBeUndefined();
	const cut = user(300);
	session.appendCompaction("Previous context", cut, 100);
	expect(startRun()).toContain("compaction is approaching");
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

it("offers an archive page for unresolved issues only when the save tool is active", () => {
	const noArchive = prepare();
	const withArchive = prepare({}, undefined, false, ["archive_save"]);
	noArchive.user(400);
	withArchive.user(400);
	expect(noArchive.startRun()).not.toContain("archive_save");
	expect(withArchive.startRun()).toContain("save it with archive_save and keep its page id in the task block");
});
