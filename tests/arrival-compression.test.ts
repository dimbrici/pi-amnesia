import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import {
	ARRIVAL_COMPRESSED,
	arrivalPlans,
	planArrivalCompression,
	projectArrivalCompression,
} from "../src/compression/arrival.js";
import { type Config, DEFAULTS } from "../src/config.js";
import { hashId, Store } from "../src/guard/store.js";
import piAmnesia from "../src/index.js";
import { Runtime } from "../src/runtime.js";
import { recallText, searchRecallText } from "../src/tools/recall-text.js";

const output = Array.from(
	{ length: 1800 },
	(_, i) => `progress item ${i}: waiting for the build worker to finish`,
).join("\n");

type TestEvent = { type?: string; message?: AgentMessage; messages?: AgentMessage[] };
type Handler = (event: TestEvent, ctx: unknown) => { messages?: AgentMessage[] } | undefined | undefined;

function resultMessage(text = output, toolName = "bash", toolCallId = "build-call") {
	return {
		role: "toolResult" as const,
		toolCallId,
		toolName,
		content: [{ type: "text" as const, text }],
		isError: false,
		timestamp: 1,
	};
}

function toolText(message: AgentMessage | undefined): string {
	return message?.role === "toolResult"
		? message.content.map((block) => (block.type === "text" ? block.text : "")).join("\n")
		: "";
}

function harness(session = SessionManager.inMemory("/tmp/pi-amnesia-arrival"), overrides: Partial<Config> = {}) {
	const handlers = new Map<string, Handler[]>();
	const settings = { ...DEFAULTS, ...overrides };
	const pi = {
		on: (name: string, handler: Handler) => {
			const list = handlers.get(name) ?? [];
			list.push(handler);
			handlers.set(name, list);
		},
		registerCommand: vi.fn(),
		registerTool: vi.fn(),
		appendEntry: (customType: string, data: unknown) => session.appendCustomEntry(customType, data),
	};
	const config = vi.spyOn(Runtime.prototype, "ensureConfig").mockImplementation(function (this: Runtime) {
		this.config = settings;
	});
	piAmnesia(pi as never);
	config.mockRestore();
	const ctx = { cwd: "/tmp/pi-amnesia-arrival", sessionManager: session };
	async function emit<T extends TestEvent>(name: string, event: T): Promise<T> {
		const ensure = vi.spyOn(Runtime.prototype, "ensureConfig").mockImplementation(function (this: Runtime) {
			this.config = settings;
		});
		try {
			for (const handler of handlers.get(name) ?? []) {
				const result = await handler(event, ctx);
				if (result?.messages) event.messages = result.messages;
			}
			return event;
		} finally {
			ensure.mockRestore();
		}
	}
	return { pi, session, emit, settings, handlers };
}

describe("arrival compression through the extension", () => {
	it("compresses the first outgoing view while original text stays recallable in Pi", async () => {
		const { session, emit } = harness();
		const message = resultMessage();
		await emit("message_end", { type: "message_end", message });
		const entryId = session.appendMessage(message);
		const projected = await emit("context", { messages: structuredClone(session.buildSessionProjection().messages) });
		expect(toolText(projected.messages[0]).length).toBeLessThan(output.length / 2);
		expect(toolText(projected.messages[0])).toContain(`recall id=${hashId(output)}`);
		expect(message.content[0].text).toBe(output);
		const branch = session.getBranch();
		expect(recallText({ id: hashId(output) }, branch as never, new Store())).toContain("progress item 0");
		expect(searchRecallText("progress item 900:", branch as never)).toContain(`[${entryId}] L901:`);
	});

	it("keeps a frozen view after settings change and reconstructs it from a branch after reload", async () => {
		const first = harness();
		const message = resultMessage();
		await first.emit("message_end", { message });
		first.session.appendMessage(message);
		const raw = first.session.buildSessionProjection().messages;
		const before = await first.emit("context", { messages: structuredClone(raw) });
		first.settings.arrivalCompressAfterTokens = 0;
		await first.emit("message_end", { message });
		expect(arrivalPlans(first.session.getBranch() as never)).toHaveLength(1);
		const reloaded = harness(first.session, { passive: true, arrivalCompressAfterTokens: 0 });
		const after = await reloaded.emit("context", { messages: structuredClone(raw) });
		expect(after.messages).toEqual(before.messages);
		expect(raw).toEqual(first.session.buildSessionProjection().messages);
	});

	it("never rewrites historical results on startup and no longer registers between-run eviction", async () => {
		const session = SessionManager.inMemory("/tmp/pi-amnesia-arrival");
		session.appendMessage(resultMessage());
		const { emit, handlers } = harness(session);
		const raw = session.buildSessionProjection().messages;
		expect((await emit("context", { messages: structuredClone(raw) })).messages).toEqual(raw);
		expect(handlers.get("agent_before_settle")).toBeUndefined();
	});

	it("keeps the original view when recording a plan fails", async () => {
		const { pi, session, emit } = harness();
		pi.appendEntry = () => {
			throw new Error("disk unavailable");
		};
		const message = resultMessage();
		await emit("message_end", { message });
		session.appendMessage(message);
		const raw = session.buildSessionProjection().messages;
		expect((await emit("context", { messages: structuredClone(raw) })).messages).toEqual(raw);
	});
});

describe("arrival plans", () => {
	it.each(["read", "recall"])("keeps fresh %s results verbatim", (toolName) => {
		expect(planArrivalCompression(resultMessage(output, toolName), 10_000)).toBeUndefined();
	});

	it("leaves nested Codemode values untouched and protects outer results that include reads", () => {
		const message = {
			...resultMessage(output, "codemode"),
			nestedCalls: { complete: true, calls: [{ name: "read" }] },
		};
		expect(planArrivalCompression(message, 10_000)).toBeUndefined();
		expect(planArrivalCompression({ ...message, nestedCalls: { complete: false, calls: [] } }, 10_000)).toBeUndefined();
		expect(
			planArrivalCompression({ ...message, nestedCalls: { complete: true, calls: [{ name: "bash" }] } }, 10_000),
		).toBeDefined();
	});

	it("respects the token threshold and an explicit zero", () => {
		expect(planArrivalCompression(resultMessage(output), 0)).toBeUndefined();
		expect(planArrivalCompression(resultMessage("a".repeat(40_000)), 10_000)).toBeUndefined();
		expect(planArrivalCompression(resultMessage("a".repeat(40_001)), 10_000)).toBeDefined();
	});

	it("preserves every distinct error line even beyond the legacy compressor's cap", () => {
		const errors = Array.from({ length: 650 }, (_, i) => `ERROR E-${i}: exact failure from component ${i}`);
		const original = `${output}\n${errors.join("\n")}\n${output}`;
		const plan = planArrivalCompression(resultMessage(original), 10_000);
		expect(plan).toBeDefined();
		for (const error of errors) expect(plan?.blocks[0].text.split("\n")).toContain(error);
		expect(plan?.blocks[0].text.length).toBeLessThan(original.length);
	});

	it("declines compression when preserving the errors cannot shrink the output", () => {
		const original = Array.from(
			{ length: 2000 },
			(_, i) => `ERROR unique-${i}: could not validate the provider's exact request`,
		).join("\n");
		expect(planArrivalCompression(resultMessage(original), 10_000)).toBeUndefined();
	});

	it("keeps collapsed error runs deduplicated, puts the recall marker at the end, and does not misfire on JSON", () => {
		const repeatedErrors = Array.from({ length: 500 }, () => "ERROR E-999: repeated transient timeout").join("\n");
		const logText = `${output}\n${repeatedErrors}\n${output}`;
		const logPlan = planArrivalCompression(resultMessage(logText), 10_000);
		expect(logPlan).toBeDefined();
		const summary = logPlan?.blocks[0].text ?? "";
		expect(summary).toContain("ERROR E-999: repeated transient timeout  (×500)");
		expect(summary).not.toContain("Additional diagnostics:");
		expect(summary.trimEnd().endsWith(`recall id=${hashId(logText)}]`)).toBe(true);

		const jsonBody = JSON.stringify(
			Array.from({ length: 800 }, (_, i) => ({ id: i, status: "ok", error: null, warning: null })),
			null,
			2,
		);
		const jsonPlan = planArrivalCompression(resultMessage(jsonBody), 10_000);
		expect(jsonPlan).toBeDefined();
		expect(jsonPlan?.blocks[0].text).not.toContain("Additional diagnostics:");
		expect(jsonPlan?.blocks[0].text.trimEnd().endsWith(`recall id=${hashId(jsonBody)}]`)).toBe(true);
	});

	it("shares guardStore so guard-hook never double-compresses arrival output and recall resolves in O(1)", async () => {
		const store = new Store();
		const message = resultMessage();
		const plan = planArrivalCompression(message, 10_000, store);
		expect(plan).toBeDefined();
		const compressed = plan?.blocks[0].text ?? "";
		expect(store.isForm("out", compressed)).toBe(true);
		expect(store.original(hashId(output))).toBe(output);

		// Running through extension hooks with guardTargetChars > 0 must not produce a second compressed marker.
		const { session, emit } = harness(undefined, { guardTargetChars: 8_000 });
		const m1 = resultMessage(output, "bash", "c1");
		await emit("message_end", { type: "message_end", message: m1 });
		session.appendMessage(m1);
		for (let i = 0; i < 6; i++) {
			session.appendMessage({
				role: "user",
				content: [{ type: "text", text: `tail ${i}` }],
				timestamp: i + 2,
			} as never);
		}
		const projected = await emit("context", { messages: structuredClone(session.buildSessionProjection().messages) });
		const text = toolText(projected.messages[0]);
		expect(text).toContain(`recall id=${hashId(output)}`);
		expect(text.match(/recall id=/g)?.length).toBe(1);
	});

	it("preserves images, assistant tool calls, signed thinking, metadata, and the original objects", () => {
		const tool = {
			...resultMessage(),
			content: [...resultMessage().content, { type: "image" as const, data: "AAAA", mimeType: "image/png" }],
			details: { exact: 42 },
			isError: true,
		};
		// Threshold 5,000 => failed-result cap 20,000 tokens; ~27,000-token output still compresses and keeps metadata.
		const plan = planArrivalCompression(tool, 5_000);
		expect(plan).toBeDefined();
		const entries = [{ type: "custom", id: "00000001", customType: ARRIVAL_COMPRESSED, data: plan }];
		const assistant = {
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "reason", thinkingSignature: "original-signature" },
				{ type: "toolCall", arguments: { command: output } },
			],
		};
		const source = [assistant, tool];
		const result = projectArrivalCompression(source, entries);
		expect(result[0]).toBe(assistant);
		const projected = result[1] as typeof tool;
		expect(projected.content[1]).toBe(tool.content[1]);
		expect(projected.details).toBe(tool.details);
		expect(projected.isError).toBe(true);
		expect(tool.content[0]).toEqual(resultMessage().content[0]);
	});

	it("replays only matching original blocks and only plans on the selected branch", () => {
		const tool = resultMessage();
		const plan = planArrivalCompression(tool, 10_000);
		const entries = [{ type: "custom", id: "00000001", customType: ARRIVAL_COMPRESSED, data: plan }];
		expect(projectArrivalCompression([tool], [])).toEqual([tool]);
		const changed = resultMessage(`${output} changed`);
		expect(projectArrivalCompression([changed], entries)[0]).toBe(changed);
		for (const data of [null, {}, { toolCallId: "x", toolName: "bash", blocks: [{ index: -1 }] }]) {
			expect(projectArrivalCompression([tool], [{ ...entries[0], data }])[0]).toBe(tool);
		}
	});

	it("keeps the first recorded form immutable and preserves prefix bytes across generated continuations", () => {
		for (let seed = 1; seed <= 24; seed++) {
			const tool = resultMessage(`${output}\njob ${seed}`, "bash", `call-${seed}`);
			const plan = planArrivalCompression(tool, 10_000);
			expect(plan).toBeDefined();
			const entries = [{ type: "custom", id: "00000001", customType: ARRIVAL_COMPRESSED, data: plan }];
			const prefix = projectArrivalCompression([tool], entries);
			const extra = resultMessage("later result", "bash", `later-${seed}`);
			const alternate = { ...plan, blocks: [{ ...plan?.blocks[0], text: "replacement would break the cache" }] };
			const result = projectArrivalCompression([tool, extra], [...entries, { ...entries[0], data: alternate }]);
			expect(JSON.stringify(result.slice(0, 1))).toBe(JSON.stringify(prefix));
			expect(result[1]).toBe(extra);
			expect(projectArrivalCompression(result, entries)).toEqual(result);
		}
	});

	it("keeps middle diagnostics visible on failed bash outputs up to 4x threshold and preserves POSIX errors on passing logs", () => {
		const make1650 = (diag: string) =>
			Array.from({ length: 1650 }, (_, i) =>
				i === 825 ? diag : `step ${String(i + 1).padStart(4, "0")}: processing deployment check ${"x".repeat(36)}`,
			).join("\n");

		// Failed results (~31k tokens <= 4 * 10k) bypass arrival compression completely so custom diagnostics stay visible.
		for (const diag of ["ERROR: E_BLUE_417", "E_BLUE_417: missing deployment target", "Permission denied: /srv/blue"]) {
			const failed = { ...resultMessage(make1650(diag)), isError: true };
			expect(planArrivalCompression(failed, 10_000)).toBeUndefined();
		}

		// Passing logs still compress by >95%, and widened ERROR_RE retains POSIX failure lines like Permission denied.
		const passingPerm = resultMessage(make1650("Permission denied: /srv/blue"));
		const plan = planArrivalCompression(passingPerm, 10_000);
		expect(plan).toBeDefined();
		const summary = plan?.blocks[0].text ?? "";
		expect(summary).toContain("Permission denied: /srv/blue");
		expect(summary.length).toBeLessThan(make1650("Permission denied: /srv/blue").length * 0.05);
	});
});
