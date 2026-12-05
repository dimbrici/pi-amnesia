// @ts-nocheck -- ported from yet-another-harness PR #16 (node:test -> vitest).
import assert from "node:assert/strict";
import { describe, it } from "vitest";

import { HARD_LIMIT_CHARS, guard, requestSize } from "../src/guard/guard.js";
import { REASONING_TRIMMED } from "../src/guard/trim.js";
import { Store } from "../src/guard/store.js";

/** guard() returns { messages, mode }: the tests take the messages, and read the mode of the last call. */
let lastMode;
const runGuard = (messages, options) => {
  const result = guard(messages, options);
  lastMode = result.mode;
  return result.messages;
};

/** Fake compressors: each returns a fixed short string, so tests do not depend on the real ones. */
const fake = { code: () => "CODE", json: () => "JSON", listing: () => "LIST", log: () => "LOG" };
const TARGET = 60_000;
const clone = (value) => structuredClone(value);
const json = (value) => JSON.stringify(value);

const user = (text) => ({ role: "user", content: text });

/** Multi-line log of about 18K chars; `seed` keeps every log distinct. */
const logText = (seed, lines = 300) =>
  Array.from({ length: lines }, (_, i) => `${seed}:${i} ${"lorem ipsum dolor sit amet ".repeat(2)}`).join("\n");

/** Assistant message with a signed thinking block and one tool call. */
const thinkingCall = (n) => ({
  role: "assistant",
  api: "anthropic-messages",
  content: [
    { type: "thinking", thinking: `plan ${n}`, thinkingSignature: `sig-${n}` },
    { type: "toolCall", id: `call-${n}`, name: "bash", arguments: { command: `run step ${n}` } },
  ],
});

const toolLog = (n, lines = 300) => ({
  role: "toolResult",
  toolCallId: `call-${n}`,
  toolName: "bash",
  content: [{ type: "text", text: logText(n, lines) }],
  isError: false,
});

/** One assistant step plus its big tool result. */
const pair = (n) => [thinkingCall(n), toolLog(n)];

/** Cut = the output differs from the raw message at that index (compared by content). */
const isCut = (out, raw, i) => json(out[i]) !== json(raw[i]);
const cutIndices = (out, raw) => raw.map((_, i) => i).filter((i) => isCut(out, raw, i));

describe("guard turn rule: signatures and frozen turns", () => {
  it("signature invariant: a signed thinking block keeps the same prefix before it in every later request", () => {
    const store = new Store();
    const check = signatureChecker();
    const conv = [user("task one")];
    const request = () => check(runGuard(clone(conv), { target: TARGET, store, compressors: fake }));
    request();
    let n = 0;
    for (let k = 0; k < 3; k++) { conv.push(...pair(++n)); request(); }
    conv.push(user("turn two"));
    request();
    for (let k = 0; k < 4; k++) { conv.push(...pair(++n)); request(); }
    conv.push(user("turn three"));
    request();
    for (let k = 0; k < 2; k++) { conv.push(...pair(++n)); request(); }
  });

  it("mid-turn reuse: the output up to the turn's last user message never changes within a turn", () => {
    const store = new Store();
    const history = [user("start"), ...pair(1), ...pair(2), ...pair(3), ...pair(4), { role: "assistant", content: [{ type: "text", text: "done" }] }, user("now")];
    const t = history.length - 1;
    const conv = history.slice();
    const outs = [runGuard(clone(conv), { target: TARGET, store, compressors: fake })];
    assert.equal(lastMode, "turn");
    for (let k = 0; k < 4; k++) {
      conv.push(...pair(10 + k));
      outs.push(runGuard(clone(conv), { target: TARGET, store, compressors: fake }));
      assert.equal(lastMode, "reuse");
    }
    assert.ok(cutIndices(outs[0], history).some((i) => i < t), "the first turn request must cut the history");
    for (const out of outs) {
      assert.deepEqual(out.slice(0, t + 1), outs[0].slice(0, t + 1));
    }
  });

  it("new turn: new cuts happen, and anything cut earlier is still cut identically", () => {
    const store = new Store();
    const done = { role: "assistant", content: [{ type: "text", text: "done" }] };
    const conv = [user("start"), ...pair(1), ...pair(2), ...pair(3), ...pair(4), ...pair(5), ...pair(6), ...pair(7), ...pair(8), done, user("turn two")];
    const outA = runGuard(clone(conv), { target: TARGET, store, compressors: fake });
    const cutA = cutIndices(outA, conv);
    assert.ok(cutA.length > 0, "turn two must cut old tool output");
    for (let k = 9; k <= 12; k++) conv.push(...pair(k));
    conv.push(done, user("turn three"));
    const outB = runGuard(clone(conv), { target: TARGET, store, compressors: fake });
    for (const i of cutA) assert.ok(isCut(outB, conv, i), `index ${i} cut in turn two must stay cut in turn three`);
    assert.ok(cutIndices(outB, conv).length > cutA.length, "turn three must cut more");
    assert.ok(requestSize(outB) < requestSize(conv), "the request is smaller than the raw history");
  });

  it("dropSignedThinking: finished turns after the first changed message lose signed reasoning only", () => {
    const store = new Store();
    const messages = [
      user("start"),                                                                                          // 0
      ...pair(1),                                                                                              // 1, 2 (signed, before the first change)
      { role: "assistant", content: [{ type: "thinking", thinking: "unsigned plan" }, { type: "text", text: "hello" }] }, // 3
      { role: "assistant", api: "anthropic-messages", content: [{ type: "thinking", thinking: "only signed", thinkingSignature: "sig-only" }] },    // 4
      ...pair(2),                                                                                              // 5, 6
      { role: "assistant", api: "anthropic-messages", content: [{ type: "redacted_thinking", data: "opaque" }, { type: "text", text: "after redacted" }] }, // 7
      { role: "assistant", api: "anthropic-messages", content: [{ type: "thinking", thinking: "legacy", signature: "sig-legacy" }, { type: "text", text: "legacy" }] }, // 8
      ...pair(3),                                                                                              // 9, 10
      ...pair(4),                                                                                              // 11, 12
      ...pair(5),                                                                                              // 13, 14
      { role: "assistant", content: [{ type: "text", text: "done" }] },                                        // 15
      user("next"),                                                                                            // 16
    ];
    const out = runGuard(clone(messages), { target: 80_000, store, compressors: fake });
    assert.ok(isCut(out, messages, 2), "the first tool result must be cut for this test to mean anything");
    assert.ok(requestSize(out) <= 80_000);
    // Before the first changed message: signed thinking is kept.
    assert.deepEqual(out[1].content[0], messages[1].content[0]);
    // After it: unsigned thinking and text stay.
    assert.deepEqual(out[3].content, messages[3].content);
    // After it: a signed-only assistant gets the placeholder.
    assert.deepEqual(out[4].content, [{ type: "text", text: REASONING_TRIMMED }]);
    // After it: signed thinking is removed, the tool call stays.
    assert.deepEqual(out[5].content.map((b) => b.type), ["toolCall"]);
    assert.deepEqual(out[5].content[0], messages[5].content[1]);
    // After it: redacted and legacy-signed thinking are removed, text stays.
    assert.deepEqual(out[7].content.map((b) => b.type), ["text"]);
    assert.deepEqual(out[8].content.map((b) => b.type), ["text"]);
    // Nothing signed is left after the first changed message.
    for (let i = 2; i < out.length; i++) {
      if (out[i].role !== "assistant") continue;
      for (const b of out[i].content) {
        assert.ok(!(b.type === "thinking" && (b.thinkingSignature || b.signature)), `signed thinking left at ${i}`);
        assert.notEqual(b.type, "redacted_thinking", `redacted thinking left at ${i}`);
      }
    }
  });

  it("no user message: mode none, nothing is cut", () => {
    const store = new Store();
    const messages = [thinkingCall(1), toolLog(1), thinkingCall(2), toolLog(2), thinkingCall(3), toolLog(3)];
    const out = runGuard(messages, { target: TARGET, store, compressors: fake });
    assert.equal(out, messages);
    assert.equal(lastMode, "none");
  });

  it("emergency: a signed turn past the hard limit keeps its newest result, is sent over the limit, and is reported", () => {
    const store = new Store();
    const hardLimit = 80_000;
    const conv = [user("start")];
    const guardNow = () => runGuard(clone(conv), { target: TARGET, store, compressors: fake, hardLimit });
    for (let k = 1; k <= 4; k++) {
      conv.push(...pair(k));
      guardNow();
      assert.equal(lastMode, k === 1 ? "turn" : "reuse");
    }
    conv.push(...pair(5));
    const emergency = guardNow();
    assert.equal(lastMode, "over");
    assert.ok(requestSize(emergency) > hardLimit, "the newest result is the latest step's, so nothing is cut to fit");
    assert.equal(json(emergency[conv.length - 1]), json(conv[conv.length - 1]), "the newest result is byte-identical");
  });

  it("emergency: an unsigned turn that fits after the emergency cut is reused, byte for byte, by the next request of the turn", () => {
    const store = new Store();
    const hardLimit = 60_000;
    const unsignedPair = (k) => [
      { role: "assistant", content: [{ type: "toolCall", id: `c${k}`, name: "bash", arguments: { command: `run ${k}` } }] },
      toolLog(k),
    ];
    const conv = [user("start")];
    for (let k = 1; k <= 5; k++) conv.push(...unsignedPair(k));
    const guardNow = () => runGuard(clone(conv), { target: TARGET, store, compressors: fake, hardLimit });
    const emergency = guardNow();
    assert.equal(lastMode, "emergency");
    assert.ok(requestSize(emergency) <= hardLimit, "the emergency result must fit the hard limit");
    assert.ok(cutIndices(emergency, conv).length > 0);

    // A small follow-up in the same turn keeps the frozen result within the hard limit, so it is reused.
    conv.push({ role: "assistant", content: [{ type: "text", text: "ok" }] }, { role: "toolResult", toolCallId: "t", toolName: "bash", content: [{ type: "text", text: "done" }], isError: false });
    const next = guardNow();
    assert.equal(lastMode, "reuse");
    assert.deepEqual(next.slice(0, emergency.length), emergency);
  });

  it("under target: the same reference is returned", () => {
    const store = new Store();
    const messages = [user("start"), thinkingCall(1), toolLog(1), user("next")];
    assert.equal(runGuard(messages, { target: 1_000_000, store, compressors: fake }), messages);
    assert.equal(runGuard(messages, { target: 1_000_000, store, compressors: fake }), messages);
  });
});

const isTurnStartLike = (m) => m.role !== "assistant" && m.role !== "toolResult";
/** A relay wake-up: pi delivers it as a custom message, which starts a turn like a user message. */
const relayEvent = (n) => ({ role: "custom", customType: "relay-event", content: `event ${n}`, display: true });
const hasSigned = (m) => m.role === "assistant" && Array.isArray(m.content) && m.content.some((b) => b.type === "thinking" && b.thinkingSignature);
const ANTH = "anthropic-messages";

describe("guard fix round 2", () => {
  it("HARD_LIMIT_CHARS is 190 000, leaving room for the system prompt and UTF-8 bytes below the provider reset", () => {
    assert.equal(HARD_LIMIT_CHARS, 190_000);
  });

  it("emergency: the current turn keeps every signed thinking block, and the newest assistant is byte-identical", () => {
    const store = new Store();
    const conv = [user("go")];
    for (let n = 1; n <= 4; n++) conv.push(thinkingCall(n), toolLog(n, 240));
    const out = runGuard(clone(conv), { target: 20_000, store, compressors: fake, hardLimit: 30_000 });
    assert.equal(lastMode, "over");
    const currentAssistants = conv.map((m, i) => [m, i]).filter(([m, i]) => i > 0 && m.role === "assistant");
    for (const [m, i] of currentAssistants) {
      assert.ok(hasSigned(out[i]), `assistant ${i} must keep its signed thinking`);
      assert.deepEqual(out[i].content[0], m.content[0]);
    }
    assert.equal(json(out[conv.length - 2]), json(conv[conv.length - 2]), "the newest assistant is byte-identical");
  });

  it("relay-driven turns: a custom message starts a turn, so new cuts happen there and mode is turn", () => {
    const store = new Store();
    const conv = [user("boot")];
    let n = 0;
    for (let ev = 0; ev < 3; ev++) {
      conv.push({ role: "assistant", content: [{ type: "text", text: "done" }] }, relayEvent(ev));
      const out = runGuard(clone(conv), { target: TARGET, store, compressors: fake });
      assert.equal(lastMode, "turn", `relay event ${ev} must start a turn`);
      if (ev > 0) assert.ok(requestSize(out) < requestSize(conv), `relay event ${ev} must cut old tool output`);
      for (let k = 0; k < 4; k++) { conv.push(...pair(++n)); runGuard(clone(conv), { target: TARGET, store, compressors: fake }); }
    }
  });

  it("no turn start at all: cut to target once, freeze the result, and reuse it on the next request", () => {
    const store = new Store();
    const conv = [];
    for (let n = 1; n <= 6; n++) conv.push(...pair(n));
    const first = runGuard(clone(conv), { target: TARGET, store, compressors: fake });
    assert.ok(requestSize(first) <= TARGET, "the fallback cut must reach the target");
    conv.push(...pair(7));
    const second = runGuard(clone(conv), { target: TARGET, store, compressors: fake });
    assert.equal(lastMode, "reuse");
    assert.deepEqual(second.slice(0, first.length), first);
  });

  it("reuse rebuilds from the current messages: two requests in one turn with no cuts return the reference they were given", () => {
    const store = new Store();
    const m1 = [user("hi")];
    const a = clone(m1);
    assert.equal(runGuard(a, { target: TARGET, store, compressors: fake }), a);
    const m2 = [user("hi"), { role: "assistant", content: [{ type: "text", text: "ok" }] }, { role: "toolResult", toolCallId: "x", toolName: "bash", content: [{ type: "text", text: "y" }], isError: false }];
    const b = clone(m2);
    assert.equal(runGuard(b, { target: TARGET, store, compressors: fake }), b);
    assert.equal(lastMode, "reuse");
  });
});

/** Tool-use assistant with a thinking block from the given provider, and no thinking when `sig` is null. */
const callWith = (n, { api = ANTH, sig = `sig-${n}` } = {}) => ({
  role: "assistant",
  api,
  content: [
    ...(sig === null ? [] : [{ type: "thinking", thinking: `plan ${n}`, thinkingSignature: sig }]),
    { type: "toolCall", id: `call-${n}`, name: "bash", arguments: { command: `run step ${n}` } },
  ],
});

describe("guard fix round 3", () => {
  it("A: a long turn with non-Anthropic thinking is cut to the hard limit, like one without thinking", () => {
    for (const [api, sig] of [
      ["openai-completions", "reasoning_content"],
      ["openai-responses", JSON.stringify({ type: "reasoning", id: "rs_1", encrypted_content: "x" })],
    ]) {
      const store = new Store();
      const conv = [user("go")];
      let last;
      for (let n = 1; n <= 12; n++) {
        conv.push(callWith(n, { api, sig }), toolLog(n));
        last = runGuard(clone(conv), { target: TARGET, store, compressors: fake, hardLimit: 80_000 });
      }
      assert.ok(requestSize(last) <= 80_000, `${api}: ${requestSize(last)} chars`);
    }
  });

  it("A: with Anthropic-signed thinking the long turn keeps every signed block and its newest result, and is reported over the limit", () => {
    const store = new Store();
    const conv = [user("go")];
    let last;
    for (let n = 1; n <= 12; n++) {
      conv.push(callWith(n), toolLog(n));
      last = runGuard(clone(conv), { target: TARGET, store, compressors: fake, hardLimit: 80_000 });
    }
    assert.equal(lastMode, "over");
    assert.equal(json(last[conv.length - 1]), json(conv[conv.length - 1]), "the newest result is byte-identical");
    for (const m of last.filter((x) => x.role === "assistant")) assert.ok(hasSigned(m), "every signed block is kept");
  });

  it("B: a steering user message right after a tool result continues the turn: reuse, head identical, tool-use assistant intact", () => {
    const store = new Store();
    const history = [user("start"), ...pair(1), ...pair(2), ...pair(3), ...pair(4), user("turn two")];
    const t = history.length - 1;
    const conv = history.slice();
    const first = runGuard(clone(conv), { target: TARGET, store, compressors: fake });
    assert.equal(lastMode, "turn");
    conv.push(callWith(10), toolLog(10));
    runGuard(clone(conv), { target: TARGET, store, compressors: fake });
    conv.push(user("steer: also check X"));
    const out = runGuard(clone(conv), { target: TARGET, store, compressors: fake });
    assert.equal(lastMode, "reuse");
    assert.equal(json(out.slice(0, t + 1)), json(first.slice(0, t + 1)));
    const ai = conv.length - 3;
    assert.deepEqual(out[ai].content.map((b) => b.type), ["thinking", "toolCall"]);
  });

  it("C: with signed blocks in the current turn, the head bytes never change across turn, reuse and emergency", () => {
    const store = new Store();
    // Big results right before the last user message: a protect-0 re-cut of the head would change them.
    const history = [user("a"), ...pair(1), ...pair(2), ...pair(3), ...pair(4), callWith(5), toolLog(5, 900), callWith(6), toolLog(6, 900),
      { role: "assistant", api: ANTH, content: [{ type: "text", text: "ok" }] }, user("b")];
    const u = history.length;
    const conv = history.slice();
    const heads = [];
    const modes = [];
    for (let n = 5; n <= 14; n++) {
      if (n === 5) runGuard(clone(conv), { target: TARGET, store, compressors: fake, hardLimit: 150_000 });
      conv.push(...pair(n));
      const out = runGuard(clone(conv), { target: TARGET, store, compressors: fake, hardLimit: 150_000 });
      heads.push(json(out.slice(0, u)));
      modes.push(lastMode);
    }
    assert.ok(modes.some((m) => m === "emergency" || m === "over"), "the scenario must reach the emergency stage");
    assert.ok(heads.every((h) => h === heads[0]), "the head must stay byte-identical");
  });

  it("C: without signed blocks in the current turn, the emergency gets under the hard limit", () => {
    const store = new Store();
    const conv = [user("go")];
    let last;
    let emergencies = 0;
    for (let n = 1; n <= 12; n++) {
      conv.push(callWith(n, { sig: null }), toolLog(n));
      last = runGuard(clone(conv), { target: TARGET, store, compressors: fake, hardLimit: 80_000 });
      if (lastMode === "emergency") emergencies++;
      assert.ok(requestSize(last) <= 80_000, `request ${n}: ${requestSize(last)} chars`);
    }
    assert.ok(emergencies > 0, "the scenario must reach the emergency stage");
  });

  it("D: with no turn start, growth past the hard limit is cut too", () => {
    const store = new Store();
    const conv = [];
    for (let n = 1; n <= 3; n++) conv.push(callWith(n, { sig: null }), toolLog(n));
    runGuard(clone(conv), { target: TARGET, store, compressors: fake, hardLimit: 80_000 });
    let last;
    for (let n = 4; n <= 5; n++) {
      conv.push(callWith(n, { sig: null }), toolLog(n));
      last = runGuard(clone(conv), { target: TARGET, store, compressors: fake, hardLimit: 80_000 });
    }
    assert.equal(lastMode, "emergency");
    assert.ok(requestSize(last) <= 80_000, `${requestSize(last)} chars`);
  });
});

/**
 * Checks every signed block against the list that was sent when the model generated it: the
 * block first shows up in the request after that one, and from then on its prefix must stay
 * exactly the bytes that were sent before it. Returns a function to feed each request's output.
 */
function signatureChecker() {
  const expected = new Map();
  let prev = null;
  return (out) => {
    out.forEach((m, i) => {
      if (m.role !== "assistant" || !Array.isArray(m.content)) return;
      for (const b of m.content) {
        if (b.type !== "thinking" || !b.thinkingSignature) continue;
        if (!expected.has(b.thinkingSignature)) {
          assert.ok(prev && prev.length === i, `block ${b.thinkingSignature} at ${i} is not right after the request that generated it`);
          expected.set(b.thinkingSignature, json(prev));
        }
        assert.equal(json(out.slice(0, i)), expected.get(b.thinkingSignature), `signed block ${b.thinkingSignature} at ${i}: prefix changed after it was generated`);
      }
    });
    prev = out;
  };
}

describe("guard fix round 4", () => {
  it("P11: a finished turn's signed final answer keeps the bytes before it when a later turn starts", () => {
    const store = new Store();
    const check = signatureChecker();
    const req = (conv) => check(runGuard(clone(conv), { target: TARGET, store, compressors: fake }));
    const fin = (n) => ({ role: "assistant", api: ANTH, content: [{ type: "thinking", thinking: "wrap", thinkingSignature: `final${n}` }, { type: "text", text: "done" }] });
    const conv = [user("one")];
    let n = 0;
    req(conv);
    for (let k = 0; k < 2; k++) { conv.push(callWith(++n), toolLog(n)); req(conv); }
    conv.push(fin(1), user("two"));
    req(conv);
    for (let k = 0; k < 3; k++) { conv.push(callWith(++n), toolLog(n)); req(conv); }
    conv.push(fin(2), user("three"));
    req(conv);
  });

  it("P12: a non-Anthropic emergency keeps the in-flight assistant (reasoning and all tool calls) byte-identical", () => {
    const store = new Store();
    const api = "openai-responses";
    const conv = [];
    for (let k = 0; k < 10; k++) conv.push(user("q" + k), { role: "assistant", api, content: [{ type: "text", text: ("answer " + k + " ").repeat(900) }] });
    conv.push(user("now"));
    runGuard(clone(conv), { target: TARGET, store, compressors: fake, hardLimit: 80_000 });
    const reasoning = { type: "thinking", thinking: "plan", thinkingSignature: JSON.stringify({ type: "reasoning", id: "rs_1", encrypted_content: "x" }) };
    const calls = Array.from({ length: 7 }, (_, i) => ({ type: "toolCall", id: `call_${i}|fc_${i}`, name: "read", arguments: { path: `f${i}` } }));
    const inFlight = { role: "assistant", api, content: [reasoning, ...calls] };
    const ai = conv.length;
    conv.push(inFlight);
    for (let i = 0; i < 7; i++) conv.push({ role: "toolResult", toolCallId: `call_${i}|fc_${i}`, toolName: "read", content: [{ type: "text", text: "x".repeat(4000) }], isError: false });
    const out = runGuard(clone(conv), { target: TARGET, store, compressors: fake, hardLimit: 80_000 });
    assert.equal(lastMode, "emergency");
    assert.equal(json(out[ai]), json(inFlight));
    assert.ok(requestSize(out) < requestSize(conv), "the request shrinks");
  });
});
