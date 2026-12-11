import { describe, expect, it, vi } from "vitest";

import {
	formatRecallCallForTui,
	formatRecallRenderedResultForTui,
	RECALL_TOOL_NAME,
	recallTool,
	registerRecallTool,
} from "../src/tools/recall.js";
import {
	branchSummary,
	observation,
	observationsDroppedEntry,
	observationsRecordedEntry,
	oldV2ObservationEntry,
	rawMessage,
	reflection,
	reflectionsRecordedEntry,
	reflectionsSupersededEntry,
	type TestEntry,
	textCustomMessage,
} from "./fixtures/session.js";

function fakeCtx(entries: TestEntry[]) {
	const getBranch = vi.fn(() => entries);
	const getEntries = vi.fn(() => {
		throw new Error("recall tool must not use getEntries");
	});
	return { ctx: { sessionManager: { getBranch, getEntries } }, getBranch, getEntries };
}

async function execute(id: string, entries: TestEntry[]) {
	const { ctx, getBranch, getEntries } = fakeCtx(entries);
	const result = await recallTool.execute("tool-1", { id }, undefined, undefined, ctx as never);
	const text = result.content
		.filter((part): part is { type: "text"; text: string } => part.type === "text")
		.map((part) => part.text)
		.join("\n");
	return { result, text, getBranch, getEntries };
}

describe("V3 recall tool", () => {
	it("keeps the public tool name and TUI call rendering", () => {
		const pi = { registerTool: vi.fn() };
		registerRecallTool(pi as never);

		expect(RECALL_TOOL_NAME).toBe("recall");
		expect(recallTool.name).toBe("recall");
		expect(recallTool.label).toBe("Recall memory evidence");
		expect(formatRecallCallForTui("aaaaaaaaaaaa")).toBe("recall aaaaaaaaaaaa");
		expect(pi.registerTool).toHaveBeenCalledWith(recallTool);
		expect(recallTool.parameters.properties).toHaveProperty("grep");
	});

	it("renders active observation source evidence", async () => {
		const obs = observation("aaaaaaaaaaaa", { content: "User likes tea.", sourceEntryIds: ["raw-1"] });
		const entries = [
			rawMessage("raw-1", "I like tea."),
			observationsRecordedEntry("om-obs", { observations: [obs], coversUpToId: "raw-1" }),
		];

		const { result, text, getBranch, getEntries } = await execute("aaaaaaaaaaaa", entries);

		expect(getBranch).toHaveBeenCalledOnce();
		expect(getEntries).not.toHaveBeenCalled();
		expect(result.details?.status).toBe("ok");
		expect(result.details?.matches[0].observation.status).toBe("active");
		expect(text).toContain("I like tea.");
		expect(formatRecallRenderedResultForTui(result, false)).toContain("✓ observation");
	});

	it("renders dropped observations as recallable but dropped", async () => {
		const obs = observation("aaaaaaaaaaaa", { content: "User likes tea.", sourceEntryIds: ["raw-1"] });
		const entries = [
			rawMessage("raw-1", "I like tea."),
			observationsRecordedEntry("om-obs", { observations: [obs], coversUpToId: "raw-1" }),
			observationsDroppedEntry("om-drop", { observationIds: ["aaaaaaaaaaaa"], coversUpToId: "om-obs" }),
		];

		const { result, text } = await execute("aaaaaaaaaaaa", entries);
		const tui = formatRecallRenderedResultForTui(result, false);

		expect(result.details?.matches[0].observation.status).toBe("dropped");
		expect(text).toContain("dropped from active memory but remains recallable");
		expect(tui).toContain("[dropped]");
	});

	it("renders reflection recall with supporting observations and sources", async () => {
		const obs = observation("aaaaaaaaaaaa", { content: "User likes tea.", sourceEntryIds: ["raw-1"] });
		const ref = reflection("eeeeeeeeeeee", ["aaaaaaaaaaaa"], { content: "User likes tea." });
		const entries = [
			rawMessage("raw-1", "I like tea."),
			observationsRecordedEntry("om-obs", { observations: [obs], coversUpToId: "raw-1" }),
			reflectionsRecordedEntry("om-ref", { reflections: [ref], coversUpToId: "om-obs" }),
		];

		const { result, text } = await execute("eeeeeeeeeeee", entries);

		expect(result.details?.status).toBe("ok");
		expect(result.details?.reflections).toHaveLength(1);
		expect(result.details?.observations).toHaveLength(1);
		expect(text).toContain("Reflections:");
		expect(text).toContain("[eeeeeeeeeeee] User likes tea.");
		expect(text).toContain("Observations:");
		expect(text).toContain("Sources:");
		expect(text).toContain("I like tea.");
	});

	it("reports missing sources as partial", async () => {
		const obs = observation("aaaaaaaaaaaa", { sourceEntryIds: ["missing-raw"] });
		const entries = [observationsRecordedEntry("om-obs", { observations: [obs], coversUpToId: "om-obs" })];

		const { result, text } = await execute("aaaaaaaaaaaa", entries);

		expect(result.details?.status).toBe("partial");
		expect(result.details?.missingSourceEntryIds).toEqual(["missing-raw"]);
		expect(text).toContain("missing: missing-raw");
	});

	it("reports an id that is neither a memory, context nor entry id", async () => {
		const { result, text } = await execute("not-valid", []);

		expect(result.details).toBeUndefined();
		expect(text).toContain("is not a memory id (12 hex chars), a context id (10) or an entry id (8)");
	});

	it("reports not found and ignores old V2 memory", async () => {
		const entries = [oldV2ObservationEntry("v2-obs")];

		const { result, text } = await execute("aaaaaaaaaaaa", entries);

		expect(result.details?.status).toBe("not_found");
		expect(text).toContain("No observation or reflection with id aaaaaaaaaaaa was found");
	});

	it("tags each source row in the TUI by its origin, in branch order", async () => {
		const obs = observation("aaaaaaaaaaaa", {
			content: "Mixed sources.",
			sourceEntryIds: ["raw-user", "raw-asst", "raw-tool", "raw-custom", "raw-summary"],
		});
		const entries = [
			rawMessage("raw-user", "I like tea."),
			rawMessage("raw-asst", "", { message: { role: "assistant", content: [{ type: "text", text: "Noted." }] } }),
			rawMessage("raw-tool", "", {
				message: {
					role: "toolResult",
					toolName: "read",
					toolCallId: "c1",
					content: [{ type: "text", text: "file body" }],
					isError: false,
				},
			}),
			textCustomMessage("raw-custom", "Relay note."),
			branchSummary("raw-summary", "Earlier work."),
			observationsRecordedEntry("om-obs", { observations: [obs], coversUpToId: "raw-summary" }),
		];

		const { result } = await execute("aaaaaaaaaaaa", entries);
		const tui = formatRecallRenderedResultForTui(result, false);
		const tags = tui
			.split("\n")
			.filter((line) => line.startsWith("✓ source"))
			.map((line) => line.match(/\[(\w+)\]/)?.[1]);

		expect(tags).toEqual(["user", "assistant", "tool", "custom", "summary"]);
		expect(result.details?.sourceEntries.map((source) => source.origin)).toEqual([
			"User",
			"Assistant",
			"Tool result: read",
			"Custom message",
			"Branch summary",
		]);
	});

	it("names tool results without a tool name as unknown", async () => {
		const obs = observation("aaaaaaaaaaaa", { sourceEntryIds: ["raw-tool"] });
		const entries = [
			rawMessage("raw-tool", "", {
				message: { role: "toolResult", toolCallId: "c1", content: [{ type: "text", text: "x" }], isError: false },
			}),
			observationsRecordedEntry("om-obs", { observations: [obs], coversUpToId: "raw-tool" }),
		];

		const { result } = await execute("aaaaaaaaaaaa", entries);

		expect(result.details?.sourceEntries.map((source) => source.origin)).toEqual(["Tool result: unknown"]);
	});

	it("lists an assistant source's tool calls by unique name, skipping malformed blocks", async () => {
		const obs = observation("aaaaaaaaaaaa", { sourceEntryIds: ["raw-asst", "raw-plain"] });
		const entries = [
			rawMessage("raw-asst", "", {
				message: {
					role: "assistant",
					content: [
						{ type: "text", text: "Let me look." },
						{ type: "toolCall", name: "read", arguments: {} },
						{ type: "toolCall", name: "grep", arguments: {} },
						{ type: "toolCall", name: "read", arguments: {} },
						{ type: "toolCall", name: 7, arguments: {} },
					],
				},
			}),
			rawMessage("raw-plain", "", { message: { role: "assistant", content: [{ type: "text", text: "plain reply" }] } }),
			observationsRecordedEntry("om-obs", { observations: [obs], coversUpToId: "raw-plain" }),
		];

		const { result } = await execute("aaaaaaaaaaaa", entries);
		const qualifiers = Object.fromEntries(
			result.details?.sourceEntries.map((source) => [source.id, source.qualifiers]) ?? [],
		);

		expect(qualifiers).toEqual({ "raw-asst": ["tool calls: read, grep"], "raw-plain": [] });
	});

	it("headlines a recall with reflections, observations, sources and tokens", async () => {
		const obs = observation("aaaaaaaaaaaa", { content: "User likes tea.", sourceEntryIds: ["raw-1"] });
		const ref = reflection("eeeeeeeeeeee", ["aaaaaaaaaaaa"], { content: "User likes tea." });
		const entries = [
			rawMessage("raw-1", "I like tea."),
			observationsRecordedEntry("om-obs", { observations: [obs], coversUpToId: "raw-1" }),
			reflectionsRecordedEntry("om-ref", { reflections: [ref], coversUpToId: "om-obs" }),
		];

		const { result } = await execute("eeeeeeeeeeee", entries);
		const header = formatRecallRenderedResultForTui(result, false).split("\n")[1];

		expect(header).toBe("✓ success · 1 reflection · 1 observation · 1 source · ~3 tokens");
	});

	it("uses plural nouns when a reflection recalls several observations and sources", async () => {
		const obsA = observation("aaaaaaaaaaaa", { sourceEntryIds: ["raw-1"] });
		const obsB = observation("bbbbbbbbbbbb", { sourceEntryIds: ["raw-2"] });
		const ref = reflection("eeeeeeeeeeee", ["aaaaaaaaaaaa", "bbbbbbbbbbbb"]);
		const entries = [
			rawMessage("raw-1", "I like tea."),
			rawMessage("raw-2", "I like coffee."),
			observationsRecordedEntry("om-obs", { observations: [obsA, obsB], coversUpToId: "raw-2" }),
			reflectionsRecordedEntry("om-ref", { reflections: [ref], coversUpToId: "om-obs" }),
		];

		const { result } = await execute("eeeeeeeeeeee", entries);
		const header = formatRecallRenderedResultForTui(result, false).split("\n")[1];

		expect(header).toBe("✓ success · 1 reflection · 2 observations · 2 sources · ~7 tokens");
	});

	it("marks a partially recalled memory as partial in the header", async () => {
		const obs = observation("aaaaaaaaaaaa", { sourceEntryIds: ["missing-raw"] });
		const entries = [observationsRecordedEntry("om-obs", { observations: [obs], coversUpToId: "om-obs" })];

		const { result } = await execute("aaaaaaaaaaaa", entries);

		expect(formatRecallRenderedResultForTui(result, false).split("\n")[1]).toBe("✓ success · 1 observation · partial");
	});

	it("headlines a missing id as a failure", async () => {
		const { result } = await execute("aaaaaaaaaaaa", [oldV2ObservationEntry("v2-obs")]);

		expect(formatRecallRenderedResultForTui(result, false).split("\n")[1]).toBe("× failure");
	});

	it("shows a text-only result as its bare text with no header", async () => {
		const { result, text } = await execute("not-valid", []);

		expect(formatRecallRenderedResultForTui(result, false)).toBe(`\n${text}`);
	});

	it("shows a header alone when a result has no body rows, notes or sources", () => {
		const details = {
			status: "ok",
			memoryId: "aaaaaaaaaaaa",
			observationId: "aaaaaaaaaaaa",
			collision: false,
			partial: false,
			reflections: [],
			directObservationMatches: [],
			observations: [],
			matches: [],
			sourceEntries: [],
			unavailableSupportingObservations: [],
			missingSourceEntryIds: [],
			nonSourceEntryIds: [],
		};

		expect(formatRecallRenderedResultForTui({ content: [], details } as never, false)).toBe("\n✓ success");
	});

	it("reports custom_message and branch_summary source origins and qualifiers", async () => {
		const obs = observation("aaaaaaaaaaaa", { sourceEntryIds: ["custom-1", "sum-1"] });
		const entries = [
			{
				type: "custom_message",
				id: "custom-1",
				parentId: null,
				timestamp: "2026-03-19T12:00:00.000Z",
				customType: "note",
				content: "remember this",
			},
			{
				type: "branch_summary",
				id: "sum-1",
				parentId: "custom-1",
				timestamp: "2026-03-19T12:01:00.000Z",
				summary: "earlier branch work",
			},
			observationsRecordedEntry("om-obs", { observations: [obs], coversUpToId: "sum-1" }),
		];

		const { result } = await execute("aaaaaaaaaaaa", entries);
		expect(result.details.sourceEntries).toMatchObject([
			{ id: "custom-1", origin: "Custom message", qualifiers: ["custom: note"] },
			{ id: "sum-1", origin: "Branch summary", qualifiers: [] },
		]);
		expect(formatRecallRenderedResultForTui(result, false)).toContain("[custom]");
		expect(formatRecallRenderedResultForTui(result, false)).toContain("[summary]");
	});

	it("renders superseded reflections with replaced-by id and reason in text and TUI", async () => {
		const obs = observation("aaaaaaaaaaaa", { sourceEntryIds: ["raw-1"] });
		const refOld = reflection("eeeeeeeeeeee", ["aaaaaaaaaaaa"], { content: "Database is SQLite." });
		const entries = [
			rawMessage("raw-1", "We use SQLite."),
			observationsRecordedEntry("obs-1", { observations: [obs], coversUpToId: "raw-1" }),
			reflectionsRecordedEntry("ref-1", { reflections: [refOld], coversUpToId: "raw-1" }),
			reflectionsSupersededEntry("sup-1", {
				supersessions: [
					{ supersededId: "eeeeeeeeeeee", replacedById: "ffffffffffff", reason: "switched to Postgres 16" },
				],
				coversUpToId: "raw-1",
			}),
		];

		const { result, text } = await execute("eeeeeeeeeeee", entries);

		expect(text).toContain(
			"[eeeeeeeeeeee] Database is SQLite. [superseded; replaced by ffffffffffff] (switched to Postgres 16)",
		);
		expect(result.details.reflections[0]).toMatchObject({
			id: "eeeeeeeeeeee",
			status: "superseded",
			replacedById: "ffffffffffff",
			supersessionReason: "switched to Postgres 16",
		});
		const tui = formatRecallRenderedResultForTui(result, false);
		expect(tui).toContain("[superseded]");
		expect(tui).toContain("replaced by ffffffffffff");
	});

	it("renders retracted reflections without replacement id in text and TUI", async () => {
		const obs = observation("aaaaaaaaaaaa", { sourceEntryIds: ["raw-1"] });
		const refOld = reflection("eeeeeeeeeeee", ["aaaaaaaaaaaa"], { content: "Staging server is down." });
		const entries = [
			rawMessage("raw-1", "Staging is down."),
			observationsRecordedEntry("obs-1", { observations: [obs], coversUpToId: "raw-1" }),
			reflectionsRecordedEntry("ref-1", { reflections: [refOld], coversUpToId: "raw-1" }),
			reflectionsSupersededEntry("sup-1", {
				supersessions: [{ supersededId: "eeeeeeeeeeee" }],
				coversUpToId: "raw-1",
			}),
		];

		const { result, text } = await execute("eeeeeeeeeeee", entries);

		expect(text).toContain("[eeeeeeeeeeee] Staging server is down. [superseded; retracted]");
		expect(result.details.reflections[0]).toMatchObject({ id: "eeeeeeeeeeee", status: "superseded" });
		expect(formatRecallRenderedResultForTui(result, false)).toContain("retracted");
	});
});
