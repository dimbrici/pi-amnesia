// @ts-nocheck -- ported from yet-another-harness PR #16 (node:test -> vitest).
import assert from "node:assert/strict";
import { describe, it } from "vitest";

import { PROTECTED_TAIL, guardMessages } from "../src/guard/trim.js";
import { MIN_COMPRESS_CHARS, compressText, guard, marker, requestSize } from "../src/guard/guard.js";
import { RETRIEVE_MAX_CHARS, retrieve } from "../src/guard/retrieve.js";
import { Store, hashId } from "../src/guard/store.js";
import { route } from "../src/guard/router.js";

/** guard() returns { messages, mode }; these tests only take the messages. */
const runGuard = (messages, options) => guard(messages, options).messages;

const big = (n, ch = "x") => ch.repeat(n);
const toolResult = (n, toolName = "web") => ({
  role: "toolResult", toolCallId: `c${n}`, toolName, content: [{ type: "text", text: big(n) }], isError: false,
});
const tailMessages = (count) => Array.from({ length: count }, (_, i) => ({ role: "user", content: `tail ${i}` }));
/** Fake compressors: each returns a fixed short string, so tests do not depend on the real ones. */
const fake = { code: () => "CODE", json: () => "JSON", listing: () => "LIST", log: () => "LOG" };
const ID_RE = /recall id=([0-9a-f]{10})\]/g;

function* stringsIn(value) {
  if (typeof value === "string") yield value;
  else if (Array.isArray(value)) for (const v of value) yield* stringsIn(v);
  else if (value && typeof value === "object") for (const v of Object.values(value)) yield* stringsIn(v);
}

/** Mirrors branchTexts in context-guard.ts: text blocks, bash output, and every string in tool-call arguments. */
function* branchTextsOf(messages) {
  for (const message of messages) {
    if (Array.isArray(message.content)) {
      for (const block of message.content) {
        if (typeof block?.text === "string") yield block.text;
        if (block?.type === "toolCall" && block.arguments !== undefined) yield* stringsIn(block.arguments);
      }
    }
    if (typeof message.output === "string") yield message.output;
  }
}

/** Fetches an id page by page, following the offset hints, and joins the pages back together. */
function reassemble(id, store, branch) {
  let acc = "";
  let offset = 0;
  for (;;) {
    const out = retrieve({ id, offset }, store, branch);
    const more = /\n\[… \d+ more chars; .*offset=(\d+)\]$/.exec(out);
    if (!more) return acc + out;
    acc += out.slice(0, more.index);
    offset = Number(more[1]);
  }
}

describe("hashId", () => {
  it("is a stable 10-char hex id, different for different text", () => {
    assert.match(hashId("abc"), /^[0-9a-f]{10}$/);
    assert.equal(hashId("abc"), hashId("abc"));
    assert.notEqual(hashId("abc"), hashId("abd"));
  });
});

describe("Store", () => {
  it("keeps originals by id and forms by scope and id, starts with zero retrievals", () => {
    const store = new Store();
    assert.equal(store.original("nope"), undefined);
    assert.equal(store.form("out", "nope"), undefined);
    assert.equal(store.retrievals, 0);
    store.remember("out", "orig", "C");
    assert.equal(store.original(hashId("orig")), "orig");
    assert.deepEqual(store.form("out", hashId("orig")), { compressed: "C", collapsed: false });
    assert.equal(store.form("arg", hashId("orig")), undefined);
    assert.equal(store.isForm("out", "C"), true);
    assert.equal(store.isForm("arg", "C"), false);
  });

  it("drops only the oldest original once more than maxOriginals entries hold one, and keeps its form", () => {
    const store = new Store({ maxOriginals: 2 });
    store.remember("out", "orig-a", "A");
    store.remember("out", "orig-b", "B");
    store.remember("out", "orig-c", "C");
    assert.equal(store.original(hashId("orig-a")), undefined);
    assert.equal(store.form("out", hashId("orig-a")).compressed, "A");
    assert.equal(store.original(hashId("orig-b")), "orig-b");
    assert.equal(store.original(hashId("orig-c")), "orig-c");
  });

  it("keys forms by scope: one text can hold a tool-output form and an argument form", () => {
    const store = new Store();
    const text = "same text";
    const id = hashId(text);
    store.remember("out", text, "OUT FORM");
    store.remember("arg", text, "ARG FORM", true);
    assert.equal(store.form("out", id).compressed, "OUT FORM");
    assert.equal(store.form("arg", id).compressed, "ARG FORM");
    assert.equal(store.form("arg", id).collapsed, true);
    assert.equal(store.original(id), text);
  });

  it("keeps the form of a dropped original, so retrieval falls back to the session", () => {
    const store = new Store({ maxOriginals: 1 });
    const text = "first\nsecond";
    const id = hashId(text);
    store.remember("out", text, "F");
    store.remember("out", "other", "O");
    assert.equal(store.form("out", id).compressed, "F");
    assert.equal(retrieve({ id }, store, () => [text]), text);
  });

  it("defaults to 2000 originals", () => {
    const store = new Store();
    for (let i = 0; i < 2001; i++) store.remember("out", `o${i}`, "c");
    assert.equal(store.original(hashId("o0")), undefined);
    assert.equal(store.original(hashId("o1")), "o1");
    assert.equal(store.original(hashId("o2000")), "o2000");
  });
});

describe("route", () => {
  it("json when the text parses as JSON", () => {
    assert.equal(route('{"a":1}', "bash"), "json");
    assert.equal(route("[1,2]", "web"), "json");
    assert.equal(route("{bad json", "web"), "plain");
  });
  it("code for read, or when enough lines look like code", () => {
    assert.equal(route("plain words\nmore", "read"), "code");
    assert.equal(route("import x from 'y'\nexport function f() {}\nconst a = 1\nlet b = 2\nfoo()", "web"), "code");
  });
  it("read output with error signals routes to log, otherwise code", () => {
    assert.equal(route("ok\nerror: boom\nok", "read"), "log");
    assert.equal(route("ok\nFAILED to parse\nok", "read"), "log");
    assert.equal(route("const a = 1;\nconst b = 2;", "read"), "code");
  });
  it("listing for search tools, or when lines look like paths", () => {
    assert.equal(route("a\nb", "grep"), "listing");
    assert.equal(route("src/a.ts:12:foo\nsrc/b.ts:3:bar\nlib/c/d.js", "web"), "listing");
  });
  it("log for bash, or on log signals", () => {
    assert.equal(route("hello", "bash"), "log");
    assert.equal(route("ok\nerror: boom\nok", "web"), "log");
    assert.equal(route("Traceback\n  at foo", "web"), "log");
    assert.equal(route("x\nx\nx", "web"), "log");
  });
  it("plain otherwise", () => {
    assert.equal(route("hello world\nsecond line", "web"), "plain");
  });
});

describe("marker", () => {
  it("has the exact shape", () => {
    assert.equal(marker("abc", "log", 5), "\n[compressed log: 5 lines → summary · full text: recall id=abc]");
  });
});

describe("requestSize", () => {
  it("ignores details", () => {
    const plain = toolResult(100);
    const withDetails = { ...plain, details: { diff: big(50_000) } };
    assert.equal(requestSize(withDetails), requestSize(plain));
    assert.equal(requestSize(plain), JSON.stringify(plain).length);
  });

  it("guard does not compress a message just because its details are large", () => {
    const messages = [{ ...toolResult(100), details: { diff: big(50_000) } }, ...tailMessages(2)];
    assert.equal(runGuard(messages, { target: 1000, store: new Store(), compressors: fake }), messages);
  });
});

describe("compressText", () => {
  it("leaves short text untouched", () => {
    const store = new Store();
    const text = big(MIN_COMPRESS_CHARS - 1);
    assert.equal(compressText(text, "read", store, fake), text);
  });

  it("ends with a marker containing the id", () => {
    const store = new Store();
    const text = big(5000);
    const out = compressText(text, "web", store, fake);
    const id = hashId(text);
    assert.ok(out.endsWith(marker(id, "plain", 1)));
    assert.equal(store.original(id), text);
  });

  it("returns the identical string on a second call even if compressors change", () => {
    const store = new Store();
    const text = big(5000);
    const first = compressText(text, "read", store, { ...fake, code: () => "A" });
    const second = compressText(text, "read", store, { ...fake, code: () => "B" });
    assert.equal(second, first);
  });

  it("does not compress an applied form again, even when the form is over MIN_COMPRESS_CHARS", () => {
    const store = new Store();
    const text = big(5000);
    const applied = compressText(text, "read", store, { ...fake, code: () => big(2500, "F") });
    assert.ok(applied.length >= MIN_COMPRESS_CHARS);
    assert.equal(compressText(applied, "read", store, { ...fake, code: () => "NEW" }), applied);
  });

  it("falls back to head and tail when the compressor returns its input", () => {
    const store = new Store();
    const text = big(5000);
    const id = hashId(text);
    const out = compressText(text, "read", store, { ...fake, code: (t) => t });
    assert.match(out, /^x{1050}\n\[…\]\nx{450}\n\[compressed plain: 1 lines/);
    assert.ok(out.endsWith(marker(id, "plain", 1)));
    assert.equal(store.form("out", id).compressed, out);
  });

  it("falls back to head and tail when the compressor result is not under 80%", () => {
    const store = new Store();
    const text = big(5000);
    const out = compressText(text, "read", store, { ...fake, code: (t) => t.slice(0, 4900) });
    assert.ok(out.endsWith(marker(hashId(text), "plain", 1)));
    assert.ok(out.length < 0.8 * text.length);
  });

  it("gives up and caches the original only when even head and tail do not fit", () => {
    // Head and tail plus the marker are about 1,600 chars, so any text of MIN_COMPRESS_CHARS or
    // more is always compressible. The give-up branch is a guard for future budget changes.
    const store = new Store();
    const text = big(MIN_COMPRESS_CHARS);
    const out = compressText(text, "read", store, { ...fake, code: (t) => t });
    assert.ok(out.length < 0.8 * text.length);
    assert.equal(store.original(hashId(text)), text);
  });
});

describe("guard", () => {
  it("returns the same reference when under target", () => {
    const messages = [toolResult(100), ...tailMessages(2)];
    assert.equal(runGuard(messages, { target: 1_000_000, store: new Store(), compressors: fake }), messages);
    assert.equal(runGuard(messages, { target: 0, store: new Store(), compressors: fake }), messages);
  });

  it("compresses old toolResult text and bashExecution output, keeping other fields", () => {
    const messages = [
      { role: "user", content: "do it" },
      toolResult(5000, "read"),
      { role: "bashExecution", command: "ls", output: big(5000, "y"), exitCode: 0 },
      ...tailMessages(6),
    ];
    const out = runGuard(messages, { target: 1500, store: new Store(), compressors: fake });
    assert.match(out[1].content[0].text, /^CODE\n\[compressed code: 1 lines/);
    assert.equal(out[1].toolCallId, "c5000");
    assert.match(out[2].output, /^LOG\n\[compressed log: 1 lines/);
    assert.equal(out[2].command, "ls");
    assert.equal(out[2].exitCode, 0);
    assert.equal(out.length, messages.length);
  });

  it("never touches the protected tail", () => {
    // The last user message starts the current turn, so the tool result after it is raw by design.
    const messages = [toolResult(5000, "read"), ...tailMessages(PROTECTED_TAIL), toolResult(5000, "read")];
    const out = runGuard(messages, { target: 1000, store: new Store(), compressors: fake });
    assert.notEqual(out[0], messages[0]);
    assert.equal(out[messages.length - 1], messages[messages.length - 1]);
  });

  it("does not touch user, assistant or compactionSummary messages in phases A and A2", () => {
    const user = { role: "user", content: big(5000) };
    const asst = { role: "assistant", content: [{ type: "text", text: big(5000) }] };
    const summary = { role: "compactionSummary", summary: big(5000) };
    const messages = [user, asst, summary, toolResult(5000, "read"), ...tailMessages(6), { role: "assistant", content: [{ type: "text", text: "done" }] }];
    const out = runGuard(messages, { target: 16_000, store: new Store(), compressors: fake });
    assert.equal(out[0], user);
    assert.equal(out[1], asst);
    assert.equal(out[2], summary);
    assert.match(out[3].content[0].text, /^\[old read output: 1 lines, 5000 chars hidden · recall id=[0-9a-f]{10}\]$/);
  });

  it("does not mutate its input", () => {
    const messages = [toolResult(5000, "read"), { role: "bashExecution", command: "x", output: big(5000), exitCode: 0 }, ...tailMessages(6)];
    const before = structuredClone(messages);
    runGuard(messages, { target: 1000, store: new Store(), compressors: fake });
    assert.deepEqual(messages, before);
  });

  it("gives identical JSON for the same input twice", () => {
    const messages = [toolResult(5000, "read"), toolResult(5000, "bash"), ...tailMessages(6)];
    const a = JSON.stringify(runGuard(messages, { target: 3000, store: new Store(), compressors: fake }));
    const b = JSON.stringify(runGuard(messages, { target: 3000, store: new Store(), compressors: fake }));
    assert.equal(a, b);
    const store = new Store();
    const c = JSON.stringify(runGuard(messages, { target: 3000, store, compressors: fake }));
    const d = JSON.stringify(runGuard(messages, { target: 3000, store, compressors: fake }));
    assert.equal(c, d);
    assert.equal(c, a);
  });

  it("keeps earlier compressed messages byte-identical when a message is appended", () => {
    const store = new Store();
    const messages = [toolResult(5000, "read"), toolResult(5000, "read"), toolResult(5000, "read"), ...tailMessages(6)];
    const first = runGuard(messages, { target: 12_000, store, compressors: fake });
    const second = runGuard([...messages, { role: "user", content: "next" }], { target: 12_000, store, compressors: fake });
    assert.notEqual(first[0], messages[0]);
    assert.equal(JSON.stringify(second[0]), JSON.stringify(first[0]));
    assert.equal(JSON.stringify(second[1]), JSON.stringify(first[1]));
  });

  it("compresses down to the 0.7 x target band, not just under target", () => {
    const results = [0, 1, 2, 3].map((i) => ({
      role: "toolResult", toolCallId: `c${i}`, toolName: "read", content: [{ type: "text", text: big(2500, "abcd"[i]) }], isError: false,
    }));
    const messages = [...results, ...tailMessages(6)];
    const out = runGuard(messages, { target: 8000, store: new Store(), compressors: fake });
    assert.ok(requestSize(out) <= 0.7 * 8000);
    assert.match(out[0].content[0].text, /^CODE/);
    assert.match(out[1].content[0].text, /^CODE/);
    assert.match(out[2].content[0].text, /^CODE/);
    assert.equal(out[3], messages[3]);
  });

  it("collapses long tool output to markers, but never rewrites tool-call arguments", () => {
    const args = { path: "a.js", body: big(5000, "q") };
    const messages = [
      { role: "assistant", content: [{ type: "toolCall", id: "t1", name: "edit", arguments: args }] },
      { role: "toolResult", toolCallId: "t2", toolName: "read", content: [{ type: "text", text: big(400) }], isError: false },
      ...tailMessages(6),
      { role: "assistant", content: [{ type: "text", text: "done" }] },
    ];
    const out = runGuard(messages, { target: 1000, store: new Store(), compressors: fake });
    assert.deepEqual(out[0].content[0].arguments, args);
    assert.equal(out[1].content[0].text, `[old read output: 1 lines, 400 chars hidden · recall id=${hashId(big(400))}]`);
    assert.equal(requestSize(out) <= 1000, false, "arguments alone are over target, so the guard cannot reach it");
  });

  it("collapses bash output and reports bash as the tool name", () => {
    const output = big(1000, "b");
    const messages = [{ role: "bashExecution", command: "c", output, exitCode: 0 }, ...tailMessages(6)];
    const out = runGuard(messages, { target: 300, store: new Store(), compressors: fake });
    assert.match(out[0].output, /^\[old bash output: 1 lines, 1000 chars hidden · recall id=[0-9a-f]{10}\]$/);
  });

  it("sticky: under-target input after a compression still gets the compressed form", () => {
    const store = new Store();
    const messages = [toolResult(5000, "read"), ...tailMessages(6)];
    const first = runGuard(messages, { target: 1000, store, compressors: fake });
    assert.notEqual(first[0], messages[0]);
    const later = runGuard(messages, { target: 1_000_000, store, compressors: fake });
    assert.notEqual(later, messages);
    assert.equal(JSON.stringify(later[0]), JSON.stringify(first[0]));
    assert.equal(later[1], messages[1]);
  });

  it("sticky: tool-call arguments are byte-identical at every target", () => {
    const store = new Store();
    const args = { body: big(2000, "q") };
    const messages = [
      { role: "assistant", content: [{ type: "toolCall", id: "t1", name: "edit", arguments: args }] },
      ...tailMessages(6),
    ];
    const first = runGuard(messages, { target: 300, store, compressors: fake });
    const later = runGuard(messages, { target: 1_000_000, store, compressors: fake });
    assert.equal(first, messages);
    assert.equal(later, messages);
    assert.deepEqual(later[0].content[0].arguments, args);
  });

  it("a collapsed text is never compressed again", () => {
    const store = new Store();
    const messages = [toolResult(5000, "read"), ...tailMessages(6)];
    const first = runGuard(messages, { target: 400, store, compressors: fake });
    const second = runGuard(messages, { target: 400, store, compressors: { ...fake, code: () => "NEW" } });
    assert.match(first[0].content[0].text, /^\[old read output/);
    assert.equal(JSON.stringify(second[0]), JSON.stringify(first[0]));
  });

  it("keeps a collapsed block collapsed when a sibling block is compressed on a later turn", () => {
    const store = new Store();
    const block0 = big(1000, "a");
    const earlier = [{ role: "toolResult", toolCallId: "m", toolName: "read", content: [{ type: "text", text: block0 }], isError: false }, ...tailMessages(6)];
    const first = runGuard(earlier, { target: 300, store, compressors: fake });
    const stub = first[0].content[0].text;
    assert.match(stub, /^\[old read output: 1 lines, 1000 chars hidden/);
    const block1 = big(5000, "c");
    const later = [
      { role: "toolResult", toolCallId: "m", toolName: "read", content: [{ type: "text", text: block0 }, { type: "text", text: block1 }], isError: false },
      ...tailMessages(6),
    ];
    const second = runGuard(later, { target: 4000, store, compressors: fake });
    assert.equal(second[0].content[0].text, stub);
    assert.match(second[0].content[1].text, /^CODE\n\[compressed code: 1 lines/);
  });

  it("never collapses tool-call arguments that are a raw string (partial JSON from an aborted stream)", () => {
    const partial = `{"path":"a.js","body":"${big(5000, "q")}`;
    const messages = [
      { role: "assistant", content: [{ type: "toolCall", id: "t1", name: "edit", arguments: partial }] },
      toolResult(5000, "read"),
      ...tailMessages(6),
      { role: "assistant", content: [{ type: "text", text: "done" }] },
    ];
    const out = runGuard(messages, { target: 6000, store: new Store(), compressors: fake });
    assert.ok(requestSize(out) <= 6000);
    assert.equal(out[0].content[0].arguments, partial);
    assert.equal(out[0], messages[0]);
  });

  it("a tool output and a write argument with the same text: only the output is compressed", () => {
    const store = new Store();
    const text = big(2500, "k");
    const messages = [
      { role: "assistant", content: [{ type: "toolCall", id: "w", name: "write", arguments: { path: "a.md", content: text } }] },
      { role: "toolResult", toolCallId: "w", toolName: "read", content: [{ type: "text", text }], isError: false },
      ...tailMessages(6),
      { role: "assistant", content: [{ type: "text", text: "done" }] },
    ];
    const first = runGuard(messages, { target: 1000, store, compressors: fake });
    assert.equal(first[0].content[0].arguments.content, text);
    assert.notEqual(first[1].content[0].text, text, "the tool output is cut");
    const later = runGuard(messages, { target: 1_000_000, store, compressors: fake });
    assert.equal(JSON.stringify(later[1]), JSON.stringify(first[1]));
    assert.equal(later[0].content[0].arguments.content, text);
  });

  it("a collapsed tool output keeps its stub, and a write argument with the same text is left whole", () => {
    const store = new Store();
    const text = big(1000, "k");
    const id = hashId(text);
    const messages = [
      { role: "assistant", content: [{ type: "toolCall", id: "w", name: "write", arguments: { content: text } }] },
      { role: "toolResult", toolCallId: "w", toolName: "read", content: [{ type: "text", text }], isError: false },
      ...tailMessages(6),
      { role: "assistant", content: [{ type: "text", text: "done" }] },
    ];
    const first = runGuard(messages, { target: 600, store, compressors: fake });
    assert.equal(first[1].content[0].text, `[old read output: 1 lines, 1000 chars hidden · recall id=${id}]`);
    assert.equal(first[0].content[0].arguments.content, text);
    const later = runGuard(messages, { target: 1_000_000, store, compressors: fake });
    assert.equal(later[1].content[0].text, first[1].content[0].text);
    assert.equal(retrieve({ id }, store, () => []), text);
  });

  it("a 300 KB single-line toolResult gets a marker and nothing is lost", () => {
    const text = big(300_000, "z");
    const store = new Store();
    const messages = [
      { role: "toolResult", toolCallId: "c1", toolName: "web", content: [{ type: "text", text }], isError: false },
      ...tailMessages(6),
    ];
    const out = runGuard(messages, { target: 80_000, store, compressors: fake });
    const id = hashId(text);
    assert.ok(out[0].content[0].text.endsWith(marker(id, "plain", 1)));
    assert.ok(requestSize(out) <= 80_000);
    assert.equal(reassemble(id, new Store(), () => branchTextsOf(messages)), text);
    assert.equal(reassemble(id, store, () => []), text);
  });

  it("a 400-message session ends within target, with every user message untouched", () => {
    // Tool-call arguments are never rewritten, so the session's arguments must fit the target by
    // themselves: each body here is 150 chars (under the collapse threshold), and only tool output is cut.
    const messages = [
      { role: "user", content: "start" },
      { role: "user", content: "details" },
    ];
    for (let i = 0; i < 200; i++) {
      messages.push({
        role: "assistant",
        content: [{ type: "toolCall", id: `t${i}`, name: "edit", arguments: { path: `src/f${i}.js`, body: big(150, String.fromCharCode(97 + (i % 26))) } }],
      });
      messages.push({ role: "toolResult", toolCallId: `t${i}`, toolName: "web", content: [{ type: "text", text: `row ${i} ${big(3000)}` }], isError: false });
    }
    messages.push(...tailMessages(6));
    const out = runGuard(messages, { target: 100_000, store: new Store(), compressors: fake });
    assert.ok(requestSize(out) <= 100_000);
    messages.forEach((m, i) => {
      if (m.role === "user") assert.equal(out[i], m, `user message ${i} must be untouched`);
    });
  });

  it("trims user messages only when collapsing is not enough", () => {
    const messages = [{ role: "user", content: big(20_000) }, ...tailMessages(6)];
    const target = 4000;
    const store = new Store();
    const out = runGuard(messages, { target, store, compressors: fake });
    assert.ok(requestSize(out) <= target);
    assert.equal(out.length, messages.length);
    assert.match(out[0].content, /recall id=[0-9a-f]{10}/);
    assert.deepEqual(out, guardMessages(messages, target, store));
  });

  it("guard run twice, then again after appending, keeps collapsed messages byte-identical", () => {
    const store = new Store();
    const messages = [
      { role: "assistant", content: [{ type: "toolCall", id: "a", name: "edit", arguments: { body: big(2000, "q") } }] },
      toolResult(5000, "read"),
      { role: "assistant", content: [{ type: "toolCall", id: "b", name: "edit", arguments: { body: big(2000, "r") } }] },
      ...tailMessages(6),
    ];
    const first = runGuard(messages, { target: 1200, store, compressors: fake });
    const second = runGuard(messages, { target: 1200, store, compressors: fake });
    assert.equal(JSON.stringify(second), JSON.stringify(first));
    const appended = runGuard([...messages, { role: "user", content: "next" }], { target: 1200, store, compressors: fake });
    first.forEach((m, i) => {
      if (m !== messages[i]) assert.equal(JSON.stringify(appended[i]), JSON.stringify(m), `message ${i}`);
    });
  });
});

describe("retrieve", () => {
  it("round trip: every marker id in guard output retrieves the exact original", () => {
    const originals = [];
    const messages = [];
    for (let i = 0; i < 4; i++) {
      const text = Array.from({ length: 400 }, (_, j) => `row ${i}-${j} ${"y".repeat(20)}`).join("\n");
      originals.push(text);
      messages.push({ role: "bashExecution", command: "c", output: text, exitCode: 0 });
    }
    messages.push(...tailMessages(6));
    const store = new Store();
    const out = runGuard(messages, { target: 2000, store, compressors: fake });
    const ids = new Set();
    for (const m of out.slice(0, 4)) for (const [, id] of m.output.matchAll(ID_RE)) ids.add(id);
    assert.ok(ids.size > 0);
    for (const id of ids) {
      const original = originals.find((t) => hashId(t) === id);
      assert.ok(original, `id ${id} should belong to an original`);
      assert.equal(retrieve({ id }, store, () => []), original);
    }
  });

  it("every marker id (compressed, collapsed, tool-call args) round-trips with an empty store and offset paging", () => {
    const messages = [];
    for (let i = 0; i < 3; i++) {
      messages.push({ role: "bashExecution", command: "c", output: Array.from({ length: 400 }, (_, j) => `b${i}-${j} ${"y".repeat(20)}`).join("\n"), exitCode: 0 });
      messages.push({ role: "assistant", content: [{ type: "toolCall", id: `a${i}`, name: "edit", arguments: { path: `f${i}`, body: big(2000, String.fromCharCode(112 + i)) } }] });
      messages.push({ role: "toolResult", toolCallId: `r${i}`, toolName: "read", content: [{ type: "text", text: big(400, String.fromCharCode(120 + i)) }], isError: false });
    }
    messages.push({ role: "toolResult", toolCallId: "long", toolName: "web", content: [{ type: "text", text: JSON.stringify({ rows: Array.from({ length: 3000 }, (_, i) => ({ i, v: "y".repeat(8) })) }) }], isError: false });
    messages.push(...tailMessages(6));
    const out = runGuard(messages, { target: 3000, store: new Store(), compressors: fake });
    const ids = new Set();
    for (const [, id] of JSON.stringify(out).matchAll(ID_RE)) ids.add(id);
    assert.ok(ids.size >= 5);
    const originals = new Map();
    for (const t of branchTextsOf(messages)) originals.set(hashId(t), t);
    for (const id of ids) {
      assert.ok(originals.has(id), `id ${id} should belong to an original`);
      assert.equal(reassemble(id, new Store(), () => branchTextsOf(messages)), originals.get(id));
    }
  });

  it("slices by lines", () => {
    const text = Array.from({ length: 300 }, (_, i) => `line ${i + 1}`).join("\n");
    const store = new Store();
    store.remember("out", text, "");
    const id = hashId(text);
    assert.equal(retrieve({ id, lines: "120-122" }, store, () => []), "L120: line 120\nL121: line 121\nL122: line 122");
    assert.equal(retrieve({ id, lines: "5" }, store, () => []), "L5: line 5");
    assert.equal(retrieve({ id, lines: "295-400" }, store, () => []), "L295: line 295\nL296: line 296\nL297: line 297\nL298: line 298\nL299: line 299\nL300: line 300");
  });

  it("accepts an open range (a-) and rejects reversed, zero and negative starts", () => {
    const text = Array.from({ length: 300 }, (_, i) => `line ${i + 1}`).join("\n");
    const store = new Store();
    const id = hashId(text);
    store.remember("out", text, "");
    assert.equal(retrieve({ id, lines: "298-" }, store, () => []), "L298: line 298\nL299: line 299\nL300: line 300");
    assert.equal(retrieve({ id, lines: "5-2" }, store, () => []), "recall: lines 5-2: end before start");
    assert.equal(retrieve({ id, lines: "0" }, store, () => []), "recall: lines start at 1");
    assert.equal(retrieve({ id, lines: "0-3" }, store, () => []), "recall: lines start at 1");
    assert.equal(retrieve({ id, lines: "-3" }, store, () => []), "recall: lines start at 1");
    assert.match(retrieve({ id, lines: "x" }, store, () => []), /^recall: lines must look like/);
  });

  it("greps with three lines of context and separates non-adjacent groups", () => {
    const lines = ["x", "match", "x", "x", "x", "x", "x", "x", "x", "match", "x", "x"];
    const text = lines.join("\n");
    const store = new Store();
    const id = hashId(text);
    store.remember("out", text, "");
    assert.equal(
      retrieve({ id, grep: "match" }, store, () => []),
      [
        "L1: x", "L2: match", "L3: x", "L4: x", "L5: x",
        "…",
        "L7: x", "L8: x", "L9: x", "L10: match", "L11: x", "L12: x",
      ].join("\n"),
    );
  });

  it("uses a literal match when the grep is an invalid regex", () => {
    const text = "a foo( b\nc";
    const store = new Store();
    const id = hashId(text);
    store.remember("out", text, "");
    assert.equal(retrieve({ id, grep: "foo(" }, store, () => []), "L1: a foo( b\nL2: c");
  });

  it("applies lines first, then grep, keeping original numbering", () => {
    const text = Array.from({ length: 10 }, (_, i) => `a${i + 1}`).join("\n");
    const store = new Store();
    const id = hashId(text);
    store.remember("out", text, "");
    assert.equal(retrieve({ id, lines: "3-6", grep: "a[45]" }, store, () => []), "L3: a3\nL4: a4\nL5: a5\nL6: a6");
  });

  it("returns the whole original with neither lines nor grep", () => {
    const text = "one\ntwo";
    const store = new Store();
    const id = hashId(text);
    store.remember("out", text, "");
    assert.equal(retrieve({ id }, store, () => []), text);
  });

  it("normalises the id: id= prefix, spaces and capitals", () => {
    const text = "one\ntwo";
    const store = new Store();
    const id = hashId(text);
    store.remember("out", text, "");
    assert.equal(retrieve({ id: `id=${id.toUpperCase()}` }, store, () => []), text);
    assert.equal(retrieve({ id: `  ${id} ` }, store, () => []), text);
  });

  it("reports no match and not found", () => {
    const text = "one\ntwo";
    const store = new Store();
    const id = hashId(text);
    store.remember("out", text, "");
    assert.equal(retrieve({ id, grep: "zzz" }, store, () => []), "recall: no line matches zzz");
    assert.equal(retrieve({ id: "0123456789" }, new Store(), () => []), "recall: id 0123456789 not found (the session may have changed)");
  });

  it("pages long output with an offset hint, and the offset reads the rest", () => {
    const text = "x".repeat(RETRIEVE_MAX_CHARS + 5000);
    const store = new Store();
    const id = hashId(text);
    store.remember("out", text, "");
    const out = retrieve({ id }, store, () => []);
    assert.equal(out, `${text.slice(0, RETRIEVE_MAX_CHARS)}\n[… 5000 more chars; call recall again with the same id and offset=${RETRIEVE_MAX_CHARS}]`);
    assert.equal(retrieve({ id, offset: RETRIEVE_MAX_CHARS }, store, () => []), text.slice(RETRIEVE_MAX_CHARS));
  });

  it("reassembles a one-line minified JSON exactly, page by page", () => {
    const text = JSON.stringify({ rows: Array.from({ length: 4000 }, (_, i) => ({ i, v: "y".repeat(10) })) });
    assert.ok(text.length > 2 * RETRIEVE_MAX_CHARS);
    const store = new Store();
    const id = hashId(text);
    store.remember("out", text, "");
    assert.equal(reassemble(id, store, () => []), text);
  });

  it("pages the selected lines and grep output too", () => {
    const text = Array.from({ length: 3000 }, (_, i) => `line ${i + 1} ${"z".repeat(20)}`).join("\n");
    const store = new Store();
    const id = hashId(text);
    store.remember("out", text, "");
    const out = retrieve({ id, lines: "1-" }, store, () => []);
    assert.match(out, /\n\[… \d+ more chars; call recall again with the same id, lines="1-" and offset=20000\]$/);
    assert.match(retrieve({ id, grep: "line" }, store, () => []), /\n\[… \d+ more chars; call recall again with the same id, grep="line" and offset=20000\]$/);
    assert.match(retrieve({ id, lines: "1-", grep: "line" }, store, () => []), /\n\[… \d+ more chars; call recall again with the same id, lines="1-", grep="line" and offset=20000\]$/);
  });

  it("says when an offset is past the end, and rejects bad offsets", () => {
    const text = "one\ntwo";
    const store = new Store();
    const id = hashId(text);
    store.remember("out", text, "");
    assert.equal(retrieve({ id, offset: 100 }, store, () => []), "recall: offset 100 is at or past the end (7 chars)");
    assert.equal(retrieve({ id, offset: 7 }, store, () => []), "recall: offset 7 is at or past the end (7 chars)");
    assert.equal(retrieve({ id, offset: 6 }, store, () => []), "o");
    assert.match(retrieve({ id, offset: -1 }, store, () => []), /^recall: offset must be a whole number/);
  });

  it("never returns an empty string: an empty original gets a message", () => {
    const store = new Store();
    store.remember("out", "", "");
    const out = retrieve({ id: hashId("") }, store, () => []);
    assert.equal(out, "recall: the selected text is empty");
    assert.equal(retrieve({ id: hashId(""), offset: 3 }, store, () => []), "recall: the selected text is empty");
  });

  it("falls back to branchTexts when the store is empty", () => {
    const text = "hello\nworld";
    const store = new Store();
    assert.equal(retrieve({ id: hashId(text) }, store, () => ["other", text]), text);
  });

  it("counts successful retrievals only", () => {
    const text = "one\ntwo";
    const store = new Store();
    const id = hashId(text);
    store.remember("out", text, "");
    retrieve({ id }, store, () => []);
    retrieve({ id: "0123456789" }, store, () => []);
    retrieve({ id, lines: "9-x" }, store, () => []);
    assert.equal(store.retrievals, 1);
    retrieve({ id, grep: "two" }, store, () => []);
    assert.equal(store.retrievals, 2);
  });
});
