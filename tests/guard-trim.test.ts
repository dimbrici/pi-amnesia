// @ts-nocheck -- ported from yet-another-harness PR #16 (node:test -> vitest).
import assert from "node:assert/strict";
import { describe, it } from "vitest";

import { DEFAULT_TARGET_CHARS, PROTECTED_TAIL, REASONING_TRIMMED, guardMessages, resolveTarget, trimMarker } from "../src/guard/trim.js";
import * as trim from "../src/guard/trim.js";
import { Store, hashId } from "../src/guard/store.js";
import { retrieve } from "../src/guard/retrieve.js";

const big = (n, ch = "x") => ch.repeat(n);
const tool = (n) => ({ role: "toolResult", toolCallId: "c", content: [{ type: "text", text: big(n) }] });
const asst = (n) => ({ role: "assistant", content: [{ type: "text", text: big(n) }, { type: "toolCall", id: "c", name: "t", arguments: {} }] });
const size = (m) => JSON.stringify(m).length;

describe("resolveTarget", () => {
  it("defaults when unset or invalid, honours 0 and numbers", () => {
    assert.equal(resolveTarget(undefined), DEFAULT_TARGET_CHARS);
    assert.equal(resolveTarget(" "), DEFAULT_TARGET_CHARS);
    assert.equal(resolveTarget("abc"), DEFAULT_TARGET_CHARS);
    assert.equal(resolveTarget("0"), 0);
    assert.equal(resolveTarget("12345"), 12345);
  });
});

describe("guardMessages", () => {
  it("returns the same array when it already fits or the guard is disabled", () => {
    const m = [tool(100)];
    assert.equal(guardMessages(m, 10_000), m);
    const huge = [tool(500_000)];
    assert.equal(guardMessages(huge, 0), huge);
  });

  it("shrinks the oldest large text under the target without dropping or reordering messages", () => {
    const m = [tool(80_000), asst(80_000), tool(80_000), ...Array.from({ length: PROTECTED_TAIL }, () => tool(300))];
    const out = guardMessages(m, 60_000);
    assert.ok(size(out) <= 60_000, `size ${size(out)}`);
    assert.equal(out.length, m.length);
    out.forEach((msg, i) => assert.equal(msg.role, m[i].role));
    assert.equal(out[1].content[1].type, "toolCall");
  });

  it("never touches the protected tail and does not mutate the input", () => {
    const tail = Array.from({ length: PROTECTED_TAIL }, () => tool(50_000));
    const m = [tool(100_000), ...tail];
    const before = JSON.stringify(m);
    const out = guardMessages(m, 100_000);
    assert.equal(JSON.stringify(m), before);
    tail.forEach((t, i) => assert.equal(out[1 + i], t));
  });

  it("leaves signed thinking alone while text trimming is enough", () => {
    const signed = { role: "assistant", content: [{ type: "thinking", thinking: big(50_000), thinkingSignature: "sig" }] };
    const m = [signed, tool(100_000), ...Array.from({ length: PROTECTED_TAIL }, () => tool(10))];
    const out = guardMessages(m, 60_000);
    assert.equal(out[0], signed);
    assert.ok(out[1].content[0].text.includes("client-side trim"));
  });

  it("stops without error when nothing more can be trimmed", () => {
    const m = [tool(1_000), ...Array.from({ length: PROTECTED_TAIL }, () => tool(400_000))];
    const out = guardMessages(m, 10_000);
    assert.equal(out.length, m.length);
  });
});

describe("guardMessages last resort", () => {
  const tail = () => Array.from({ length: PROTECTED_TAIL }, () => tool(10));
  const think = (n) => ({ type: "thinking", thinking: big(n), thinkingSignature: "sig" });

  it("drops old signed reasoning and keeps tool calls paired with their results", () => {
    const m = [{ role: "assistant", content: [think(60_000), { type: "toolCall", id: "c1", name: "t", arguments: { a: 1 } }] }, tool(50), ...tail()];
    const out = guardMessages(m, 20_000);
    assert.ok(size(out) <= 20_000);
    assert.deepEqual(out[0].content.map((b) => b.type), ["toolCall"]);
    assert.equal(out[1], m[1]);
  });

  it("keeps tool-call arguments byte-identical while old reasoning is dropped", () => {
    const args = { path: "f", content: big(40_000) };
    const old = { role: "assistant", content: [{ type: "thinking", thinking: big(20_000), thinkingSignature: "sig" }, { type: "toolCall", id: "c1", name: "write", arguments: args }] };
    const recent = { role: "assistant", content: [{ type: "toolCall", id: "c9", name: "write", arguments: { content: big(40_000) } }] };
    const m = [old, ...tail().slice(0, 5), recent];
    const out = guardMessages(m, 50_000);
    assert.deepEqual(out[0].content.map((b) => b.type), ["toolCall"]);
    assert.equal(JSON.stringify(out[0].content[0].arguments), JSON.stringify(args));
    assert.equal(out[0].content[0].arguments.content.length, 40_000);
    assert.ok(!JSON.stringify(out[0].content[0].arguments).includes("hidden"));
    assert.equal(out[out.length - 1], recent);
  });

  it("keeps a reasoning-only old message non-empty", () => {
    const m = [{ role: "assistant", content: [think(60_000)] }, ...tail()];
    const out = guardMessages(m, 10_000);
    assert.equal(out[0].content[0].text, REASONING_TRIMMED);
  });
});

describe("guardMessages priorities", () => {
  const tail = () => Array.from({ length: PROTECTED_TAIL }, () => tool(10));
  const user = (text) => ({ role: "user", content: [{ type: "text", text }] });

  it("leaves user messages intact while other content can be trimmed", () => {
    const decisions = `D2: C\n${big(6_000, "a")}\nD5: option B`;
    const m = [user(decisions), tool(80_000), asst(40_000), ...tail()];
    const out = guardMessages(m, 30_000);
    assert.ok(size(out) <= 30_000, `size ${size(out)}`);
    assert.equal(out[0], m[0]);
  });

  it("trims old tool output before assistant text, even when the assistant turn is older", () => {
    const m = [asst(20_000), tool(60_000), ...tail()];
    const out = guardMessages(m, 30_000);
    assert.equal(out[0], m[0]);
    assert.notEqual(out[1], m[1]);
  });

  it("trims a user message only as a last resort, keeping its start and end", () => {
    const text = `START ${big(200_000, "a")} END-D5`;
    const m = [user(text), ...tail()];
    const out = guardMessages(m, 20_000);
    const kept = out[0].content[0].text;
    assert.ok(kept.startsWith("START"));
    assert.ok(kept.endsWith("END-D5"));
  });

  it("marks trimmed spots so the model knows the session still holds the original", () => {
    const m = [tool(80_000), ...tail()];
    const out = guardMessages(m, 10_000);
    assert.match(out[0].content[0].text, /client-side trim.*full text is still in the session/);
  });

  it("treats compaction summaries and extension relays like user messages", () => {
    const summary = { role: "compactionSummary", summary: big(20_000, "s") };
    const relay = { role: "custom", customType: "relay", content: big(20_000, "r") };
    const m = [summary, relay, tool(80_000), ...tail()];
    const out = guardMessages(m, 50_000);
    assert.ok(size(out) <= 50_000, `size ${size(out)}`);
    assert.equal(out[0], summary);
    assert.equal(out[1], relay);
  });
});

describe("text-only roles outside the message content", () => {
  const tail = () => Array.from({ length: PROTECTED_TAIL }, () => tool(10));
  const user = (text) => ({ role: "user", content: [{ type: "text", text }] });
  const bash = (n) => ({ role: "bashExecution", command: "npm test", output: big(n), exitCode: 0, cancelled: false, truncated: false, timestamp: 1 });
  const summary = (role, n, ch = "s") => ({ role, summary: big(n, ch), tokensBefore: 1_000, timestamp: 1 });

  it("trims a 300 KB bashExecution output under the target and keeps its other fields", () => {
    const m = [bash(300_000), ...tail()];
    const out = guardMessages(m, 80_000);
    assert.ok(size(out) <= 80_000, `size ${size(out)}`);
    assert.match(out[0].output, /client-side trim/);
    assert.equal(out[0].command, "npm test");
    assert.equal(out[0].exitCode, 0);
  });

  for (const role of ["compactionSummary", "branchSummary"]) {
    it(`trims a 300 KB ${role} summary under the target`, () => {
      const m = [summary(role, 300_000), ...tail()];
      const out = guardMessages(m, 80_000);
      assert.ok(size(out) <= 80_000, `size ${size(out)}`);
      assert.match(out[0].summary, /chars hidden; search them with recall id=/);
      assert.equal(out[0].role, role);
      assert.equal(out[0].tokensBefore, 1_000);
    });
  }

  it("trims summaries only after real user messages", () => {
    const s = summary("compactionSummary", 40_000);
    const u = user(big(50_000, "u"));
    const m = [s, u, ...tail()];
    const out = guardMessages(m, 60_000);
    assert.ok(size(out) <= 60_000, `size ${size(out)}`);
    assert.equal(out[0], s);
    assert.ok(out[1].content[0].text.length < 10_000);
  });

  it("trims summaries when trimming user messages is not enough", () => {
    const s = summary("branchSummary", 40_000);
    const u = user(big(1_600, "u"));
    const m = [s, u, ...tail()];
    const out = guardMessages(m, 10_000);
    assert.ok(size(out) <= 10_000, `size ${size(out)}`);
    assert.equal(out[1], u);
    assert.match(out[0].summary, /chars hidden; search them with recall id=/);
  });
});

describe("no nested trim markers", () => {
  const tail = () => Array.from({ length: PROTECTED_TAIL }, () => tool(10));
  const sizeWith = (text) => size([{ role: "toolResult", toolCallId: "c", content: [{ type: "text", text }] }, ...tail()]);
  const count = (text) => text.split("client-side trim").length - 1;

  it("a 100k text trimmed at 4000 then 1500 carries one marker with the right hidden count", () => {
    const text4000 = `${big(2_800)}\n${trimMarker(96_000)}\n${big(1_200)}`;
    const text1500 = `${big(1_050)}\n${trimMarker(98_500)}\n${big(450)}`;
    const source = [tool(100_000), ...tail()];

    const first = guardMessages(source, sizeWith(text4000));
    assert.equal(first[0].content[0].text, text4000);

    const second = guardMessages(first, sizeWith(text1500));
    assert.equal(second[0].content[0].text, text1500);
    assert.equal(count(second[0].content[0].text), 1);
  });

  it("repeated trims down to 600 chars keep one marker and hidden = original - kept", () => {
    const source = [tool(100_000), ...tail()];
    const once = guardMessages(source, 1);
    const text = once[0].content[0].text;
    assert.equal(text, `${big(420)}\n${trimMarker(99_400)}\n${big(180)}`);
    assert.equal(count(text), 1);
  });

  it("trimming an already trimmed message again in a later call does not nest markers", () => {
    const source = [tool(100_000), ...tail()];
    const once = guardMessages(source, 1);
    const twice = guardMessages(once, 1);
    assert.equal(twice[0].content[0].text, once[0].content[0].text);
    assert.equal(count(twice[0].content[0].text), 1);
  });
});

describe("details are not sent to the model", () => {
  const tail = () => Array.from({ length: PROTECTED_TAIL }, () => tool(10));

  it("a message with huge details but small content is not trimmed", () => {
    const m = [{ role: "toolResult", toolCallId: "c", content: [{ type: "text", text: "ok" }], details: { blob: big(500_000) } }, ...tail()];
    const out = guardMessages(m, 10_000);
    assert.equal(out, m);
  });

  it("details do not count toward the size when content is trimmed", () => {
    const details = { blob: big(50_000) };
    const m = [{ role: "toolResult", toolCallId: "c", content: [{ type: "text", text: big(100_000) }], details }, ...tail()];
    const out = guardMessages(m, 80_000);
    assert.equal(out[0].details, details);
    assert.match(out[0].content[0].text, /client-side trim/);
    assert.ok(size(out) <= 80_000, `size ${size(out)}`);
  });
});

describe("requestSize", () => {
  it("counts only what reaches the model: pi metadata is left out", async () => {
    const { requestSize } = await import("../src/guard/trim.js");
    const bare = { role: "assistant", content: [{ type: "text", text: "hi" }] };
    const withMeta = { ...bare, usage: { input: 1, output: 2, cost: { total: 3 } }, responseId: "r".repeat(100), timestamp: 1, model: "m", api: "a", provider: "p", stopReason: "stop", details: { big: "x".repeat(1000) } };
    assert.equal(requestSize([withMeta]), requestSize([bare]));
  });

  it("still counts metadata-named keys nested inside content, such as tool arguments", async () => {
    const { requestSize } = await import("../src/guard/trim.js");
    const call = (args) => ({ role: "assistant", content: [{ type: "toolCall", id: "c", name: "t", arguments: args }] });
    const small = requestSize([call({ a: "" })]);
    const nested = requestSize([call({ a: "", model: "x".repeat(100), details: "y".repeat(100) })]);
    assert.ok(nested - small >= 200, `nested keys counted: ${nested - small}`);
  });

  it("defaults to a 150000-char target, well under the ~280 KB body limit", () => {
    assert.equal(DEFAULT_TARGET_CHARS, 150_000);
  });
});

describe("raw string tool-call arguments", () => {
  it("are left alone by the last-resort trim: providers expect an object there", () => {
    const raw = { role: "assistant", content: [{ type: "toolCall", id: "c", name: "t", arguments: `{"partial": "${"z".repeat(40_000)}` }] };
    const m = [raw, ...Array.from({ length: PROTECTED_TAIL }, () => tool(10))];
    const out = guardMessages(m, 5_000);
    assert.equal(out[0].content[0].arguments, raw.content[0].arguments);
  });
});

describe("budget cuts of user messages and summaries", () => {
  const tail = () => Array.from({ length: PROTECTED_TAIL }, () => tool(10));
  const hex12 = (k) => k.toString(16).padStart(12, "0");
  const reflectionText = (k) => `reflection ${k} text ${"text ".repeat(37)}`;
  const omLine = (k) => `[${hex12(k)}] ${reflectionText(k)}`;
  const omSummary = (reflections, observations = 8) => {
    const head = "These are condensed memories from earlier in this session.\nKeep them as context.\n\n## Reflections\n";
    const refl = Array.from({ length: reflections }, (_, k) => omLine(k + 1)).join("\n");
    const obs = Array.from({ length: observations }, (_, k) => `[${hex12(0x5a0000 + k)}] 2026-12-02T10:00:00.000Z [critical] observation ${k} keep this`).join("\n");
    return `${head}${refl}\n\n## Observations\n${obs}\n`;
  };
  const compSummary = (summary) => ({ role: "compactionSummary", summary, tokensBefore: 1, timestamp: 1 });
  const omMarkerRe = /\[(\d+) older reflections hidden; [^\]]*? recall id=([0-9a-f]{10}) grep=/;

  it("drops the oldest OM reflections as whole lines and keeps the header and observations", () => {
    const summary = omSummary(1500);
    assert.ok(summary.length > 280_000, `fixture size ${summary.length}`);
    const m = [compSummary(summary), ...tail()];
    const out = trim.guardMessages(m, 150_000, new Store());
    const text = out[0].summary;
    assert.ok(size(out) <= 150_000, `size ${size(out)}`);
    assert.ok(text.startsWith("These are condensed memories"));
    assert.equal(text.slice(text.indexOf("## Observations")), summary.slice(summary.indexOf("## Observations")));
    const found = omMarkerRe.exec(text);
    assert.ok(found, "marker with id");
    assert.equal(found[2], hashId(summary));
    assert.ok(text.includes(omLine(1500)), "newest reflection kept");
    assert.ok(!text.includes(omLine(1)), "oldest reflection hidden");
    const sourceLines = new Set(summary.split("\n"));
    for (const line of text.split("\n")) {
      assert.ok(sourceLines.has(line) || /^\[\d+ older reflections hidden;/.test(line), `not a whole line: ${line.slice(0, 40)}`);
    }
    assert.ok(text.length > 90_000, `kept ${text.length}`);
  });

  it("keeps the hidden reflections retrievable by grep", () => {
    const summary = omSummary(1500);
    const store = new Store();
    const out = trim.guardMessages([compSummary(summary), ...tail()], 150_000, store);
    const id = omMarkerRe.exec(out[0].summary)[2];
    const back = retrieve({ id, grep: reflectionText(1) }, store, () => []);
    assert.ok(back.includes(reflectionText(1)), back.slice(0, 200));
  });

  it("cuts a long multi-line user message on whole lines and keeps it retrievable", () => {
    const lines = Array.from({ length: 4000 }, (_, k) => `line ${k} ${"u".repeat(40)}`);
    const text = lines.join("\n");
    const store = new Store();
    const m = [{ role: "user", content: [{ type: "text", text }] }, ...tail()];
    const out = trim.guardMessages(m, 50_000, store);
    const kept = out[0].content[0].text;
    assert.ok(size(out) <= 50_000, `size ${size(out)}`);
    assert.ok(!kept.includes("line 2000 "), "middle line is hidden");
    const sourceLines = new Set(lines);
    const markerRe = /^\[… \d+ lines, \d+ chars hidden; search them with recall id=([0-9a-f]{10}) grep="[^"]*" or lines="[^"]*"\]$/;
    let id;
    for (const line of kept.split("\n")) {
      const hit = markerRe.exec(line);
      if (hit) { id = hit[1]; continue; }
      assert.ok(sourceLines.has(line), `not an input line: ${line.slice(0, 40)}`);
    }
    assert.equal(id, hashId(text));
    const back = retrieve({ id, grep: "line 2000 " }, store, () => []);
    assert.match(back, /line 2000 u/);
  });

  it("falls back to a character cut with the id marker for one giant line", () => {
    const text = "g".repeat(200_000);
    const m = [{ role: "user", content: text }, ...tail()];
    const out = trim.guardMessages(m, 20_000, new Store());
    const kept = out[0].content;
    assert.ok(size(out) <= 20_000, `size ${size(out)}`);
    assert.ok(kept.startsWith("ggg") && kept.endsWith("ggg"));
    assert.match(kept, /\[… \d+ lines, \d+ chars hidden; search them with recall id=[0-9a-f]{10} grep="[^"]*" or lines="[^"]*"\]/);
    assert.ok(kept.includes(`id=${hashId(text)} grep=`));
  });

  it("re-applies the stored cut when a later call has slightly larger other messages", () => {
    const summary = omSummary(1500);
    const store = new Store();
    const mk = (extra) => [compSummary(summary), { role: "user", content: [{ type: "text", text: "x".repeat(extra) }] }, ...tail()];
    const first = trim.guardMessages(mk(1_000), 150_000, store);
    const second = trim.guardMessages(mk(1_200), 150_000, store);
    assert.ok(size(second) <= 150_000, `size ${size(second)}`);
    assert.ok(first[0].summary.length > 90_000, `kept ${first[0].summary.length}`);
    assert.equal(second[0].summary, first[0].summary);
  });

  it("cutLines returns the text unchanged when nothing needs cutting", () => {
    const text = Array.from({ length: 400 }, (_, k) => `row ${k} ${"v".repeat(40)}`).join("\n");
    assert.equal(trim.cutLines(text, 0, "id"), text);
    assert.equal(trim.cutLines(text, -5, "id"), text);
    assert.equal(trim.cutOmSummary(text, 0, "id"), text);
  });

  it("cutLines keeps at least MIN_KEEP chars when the need is larger than the text", () => {
    const text = Array.from({ length: 400 }, (_, k) => `row ${String(k).padStart(4, "0")} ${"v".repeat(40)}`).join("\n");
    const cut = trim.cutLines(text, 1_000_000, "abc");
    const kept = cut.split("\n").filter((l) => !l.startsWith("[… ")).join("\n");
    assert.ok(kept.length >= 1_900 && kept.length <= 2_000, `kept ${kept.length}`);
    assert.match(cut, /\[… \d+ lines, \d+ chars hidden; search them with recall id=abc grep="[^"]*" or lines="[^"]*"\]/);
  });

  it("cutOmSummary drops just enough old reflections and keeps the newest one", () => {
    const summary = omSummary(10);
    const cut = trim.cutOmSummary(summary, 500, "id1");
    const found = /\[(\d+) older reflections hidden; /.exec(cut);
    assert.ok(found, "marker");
    assert.ok(summary.length - cut.length >= 500, `removed ${summary.length - cut.length}`);
    assert.ok(cut.includes(omLine(10)));
    assert.equal(cut.slice(cut.indexOf("## Observations")), summary.slice(summary.indexOf("## Observations")));
  });

  it("cutOmSummary with a need beyond all but the newest reflection still cuts the rest with cutLines", () => {
    const summary = omSummary(3);
    const cut = trim.cutOmSummary(summary, 1_000_000, "id2");
    assert.match(cut, /\[2 older reflections hidden; /);
    assert.ok(cut.includes(omLine(3)));
    assert.ok(cut.length < summary.length);
  });
});

describe("budget cut: never longer, marker wording, LRU", () => {
  const tail = () => Array.from({ length: PROTECTED_TAIL }, () => tool(10));
  const hex12 = (k) => k.toString(16).padStart(12, "0");
  const reflectionText = (k) => `reflection ${k} text ${"text ".repeat(37)}`;
  const compSummary = (summary) => ({ role: "compactionSummary", summary, tokensBefore: 1, timestamp: 1 });
  const omSummary = (reflections, observations = 8) => {
    const head = "These are condensed memories from earlier in this session.\nKeep them as context.\n\n## Reflections\n";
    const refl = Array.from({ length: reflections }, (_, k) => `[${hex12(k + 1)}] ${reflectionText(k + 1)}`).join("\n");
    const obs = Array.from({ length: observations }, (_, k) => `[${hex12(0x5a0000 + k)}] 2026-12-02T10:00:00.000Z [critical] observation ${k} keep this`).join("\n");
    return `${head}${refl}\n\n## Observations\n${obs}\n`;
  };

  it("never returns an OM summary longer than its input", () => {
    const head = ["# OM", "## Reflections", `[0123456789ab] ${"a".repeat(20)}`, `[0123456789ac] ${"b".repeat(20)}`, "## Observations", ""].join("\n");
    const text = head + "x".repeat(1670 - head.length);
    assert.equal(text.length, 1_670);
    assert.equal(trim.cutOmSummary(text, 10, "abcdef0123"), text);
  });

  it("leaves a short summary unchanged and stores no trim form for it", () => {
    const text = ["These are condensed memories.", "## Reflections", `[0123456789ab] ${"a".repeat(20)}`, `[0123456789ac] ${"b".repeat(20)}`, "## Observations", "x".repeat(1600)].join("\n");
    const store = new Store();
    const m = [compSummary(text), ...tail()];
    const out = trim.guardMessages(m, 1_000, store);
    assert.equal(out[0], m[0]);
    assert.equal(store.form("trim", hashId(text)), undefined);
  });

  it("the OM marker tells the model the hidden text may hold what it needs", () => {
    const out = trim.guardMessages([compSummary(omSummary(1500)), ...tail()], 150_000, new Store());
    assert.match(out[0].summary, /\[\d+ older reflections hidden; they may hold facts, decisions or codes you need\. Search them with recall id=[0-9a-f]{10} grep="<word>" before saying something is unknown\]/);
  });

  it("the generic cut marker says how to search the hidden lines", () => {
    const text = Array.from({ length: 4000 }, (_, k) => `line ${k} ${"u".repeat(40)}`).join("\n");
    const out = trim.guardMessages([{ role: "user", content: text }, ...tail()], 50_000, new Store());
    assert.match(out[0].content, /\[… \d+ lines, \d+ chars hidden; search them with recall id=[0-9a-f]{10} grep="<word>" or lines="a-b"\]/);
  });

  it("a reused trim form keeps its original alive while newer originals are added", () => {
    const store = new Store({ maxOriginals: 3 });
    const S = omSummary(1500);
    const first = trim.guardMessages([compSummary(S), ...tail()], 150_000, store);
    for (let i = 0; i < 6; i++) {
      const reused = trim.guardMessages([compSummary(S), ...tail()], 150_000, store);
      assert.equal(reused[0].summary, first[0].summary, `reuse ${i} is the stored form`);
      const other = `other ${i} ${big(300_000, "o")}`;
      trim.guardMessages([{ role: "user", content: [{ type: "text", text: other }] }, ...tail()], 150_000, store);
    }
    assert.ok(store.original(hashId(S)) !== undefined, "original still stored");
    assert.match(retrieve({ id: hashId(S), lines: "1-1" }, store, () => []), /^L1: These are condensed memories/);
  });
});

