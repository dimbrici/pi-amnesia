// @ts-nocheck -- ported from yet-another-harness PR #16 (node:test -> vitest).
import assert from "node:assert/strict";
import { describe, it } from "vitest";

import { guard, requestSize } from "../src/guard/guard.js";
import { Store } from "../src/guard/store.js";

/** guard() returns { messages, mode }: the tests take the messages, and read the mode of the last call. */
let lastMode;
const runGuard = (messages, options) => {
  const result = guard(messages, options);
  lastMode = result.mode;
  return result.messages;
};

/** Fake compressors, as in the turns test: fixed short output, so the test does not depend on the real ones. */
const fake = { code: () => "CODE", json: () => "JSON", listing: () => "LIST", log: () => "LOG" };
const TARGET = 10_000;
const HARD = 20_000;
const json = (value) => JSON.stringify(value);
const clone = (value) => structuredClone(value);

const user = (text) => ({ role: "user", content: text });

/** Text of about `chars` characters, distinct for each seed. */
const text = (seed, chars) => {
  let out = "";
  for (let i = 0; out.length < chars; i++) out += `${seed} line ${i} lorem ipsum dolor sit amet\n`;
  return out.slice(0, chars);
};

/** An assistant step with unsigned prose (about 3K chars) and one tool call. */
const step = (n) => ({
  role: "assistant",
  content: [
    { type: "text", text: text(`thought ${n}`, 3_000) },
    { type: "toolCall", id: `call-${n}`, name: "read", arguments: { path: `file-${n}.ts` } },
  ],
});

/** Tool output for the call with this id. */
const output = (id, chars = 18_000) => ({
  role: "toolResult",
  toolCallId: id,
  toolName: "read",
  content: [{ type: "text", text: text(`out ${id}`, chars) }],
  isError: false,
});

/** A recall result carrying `body`. */
const retrieved = (id, body) => ({
  role: "toolResult",
  toolCallId: id,
  toolName: "recall",
  content: [{ type: "text", text: body }],
  isError: false,
});

/**
 * One long turn with no signed blocks: nine steps whose prose alone is about 27K chars (above
 * HARD), eight old outputs, then eight tool results from one parallel call after the last step.
 * `retrievedAfter` lists call numbers after whose output a recall result is inserted.
 */
function longTurn(retrievedAfter = []) {
  const conv = [user("task")];
  for (let n = 1; n <= 8; n++) {
    conv.push(step(n), output(`call-${n}`));
    if (retrievedAfter.includes(n)) conv.push(retrieved(`retrieve-${n}`, text(`retrieved ${n}`, 6_000)));
  }
  conv.push(step(9));
  for (let k = 0; k < 8; k++) conv.push(output(`parallel-${k}`, 2_500));
  return conv;
}

const guardNow = (conv, store) => runGuard(clone(conv), { target: TARGET, store, compressors: fake, hardLimit: HARD });

describe("context-guard pins: the latest step and recall results are never cut", () => {
  it("over the hard limit: every result of the latest step reaches the model byte-identical, and the over-limit send is reported", () => {
    const conv = longTurn();
    const store = new Store();
    const out = guardNow(conv, store);

    assert.equal(lastMode, "over", "a request still over the hard limit is reported as over");
    assert.ok(requestSize(out) > HARD, "the request is sent over the limit: nothing was invented to force it under");
    const newest = conv.map((_, i) => i).filter((i) => i >= conv.length - 8);
    for (const i of newest) assert.equal(json(out[i]), json(conv[i]), `newest result at index ${i} must be unchanged`);
  });

  it("over the hard limit: older tool output is still cut, so the newest results are kept by rule and not by accident", () => {
    const conv = longTurn();
    const out = guardNow(conv, new Store());
    const cutOlder = conv.some((m, i) => m.role === "toolResult" && i < conv.length - 8 && json(out[i]) !== json(m));
    assert.ok(cutOlder, "some older tool output must have been cut");
  });

  it("recall results of the current turn are byte-identical wherever they sit in it", () => {
    const conv = longTurn([1, 4, 7]);
    const store = new Store();
    const out = guardNow(conv, store);
    const retrievals = conv.map((m, i) => i).filter((i) => conv[i].toolName === "recall");
    assert.equal(retrievals.length, 3);
    for (const i of retrievals) assert.equal(json(out[i]), json(conv[i]), `recall result at index ${i} must be unchanged`);
  });

  it("a recall result of an earlier finished turn is ordinary tool output and may be cut; one in the current turn is not", () => {
    const conv = [
      user("task"),
      step(1),
      retrieved("retrieve-old", text("old retrieved", 6_000)),
      step(2),
      output("call-2"),
      step(3),
      output("call-3"),
      step(4),
      output("call-4"),
      { role: "assistant", content: [{ type: "text", text: "done" }] },
      user("next"),
      step(5),
      retrieved("retrieve-now", text("now retrieved", 6_000)),
      step(6),
      output("call-6"),
    ];
    const out = guardNow(conv, new Store());
    assert.notEqual(json(out[2]), json(conv[2]), "the earlier retrieval may be cut once its turn is finished");
    assert.equal(json(out[12]), json(conv[12]), "the retrieval of the current turn must reach the model as it was");
  });

  it("a steered turn: a tool result followed by a steering message and a relay event stays byte-identical", () => {
    // The model's step produced the result; the user steered and a relay event arrived before its next call.
    const conv = [user("task"), step(1), output("call-1"), user("steer"), { role: "custom", customType: "relay-event", content: "event 1", display: true }];
    for (let k = 1; k <= 5; k++) conv.push(user(`more ${k}`));
    const out = guardNow(conv, new Store());
    assert.equal(json(out[2]), json(conv[2]), "the result of the step must reach the model as it was");
  });

  it("guard returns the mode with the messages: over when the latest step alone is too big, off with target 0", () => {
    const conv = longTurn();
    const { messages, mode } = guard(clone(conv), { target: TARGET, store: new Store(), compressors: fake, hardLimit: HARD });
    assert.equal(mode, "over");
    assert.ok(requestSize(messages) > HARD);
    assert.deepEqual(guard(conv, { target: 0, store: new Store() }), { messages: conv, mode: "off" });
  });

  it("a recall result of the current turn whose text equals an earlier collapsed original is not collapsed again, even over the limit", () => {
    const store = new Store();
    const original = text("out call-1", 18_000);
    // Earlier request: output call-1 is old and gets collapsed, which leaves a sticky form for its text.
    const first = [user("task"), step(1), output("call-1"), step(2), output("call-2"), step(3), output("call-3"), user("next")];
    const firstOut = guardNow(first, store);
    assert.notEqual(json(firstOut[2]), json(first[2]), "the original must be collapsed first for this test to mean anything");

    // Current turn: the model fetched that same text back. The request is over the limit, so the
    // emergency cut runs over the whole list, and the sticky form must not reach the retrieval.
    const later = [
      ...first,
      user("later"),
      step(5),
      retrieved("retrieve-1", original),
      step(6),
      output("call-6"),
      { role: "assistant", content: [{ type: "text", text: "ok" }] },
      { role: "assistant", content: [{ type: "text", text: "ok again" }] },
      { role: "assistant", content: [{ type: "text", text: "ok 3" }] },
      { role: "assistant", content: [{ type: "text", text: "ok 4" }] },
    ];
    const out = guardNow(later, store);
    assert.ok(["emergency", "over"].includes(lastMode), "the scenario must reach the emergency stage");
    const at = later.findIndex((m) => m.toolCallId === "retrieve-1");
    assert.equal(json(out[at]), json(later[at]), "the retrieved text must reach the model as it was");
  });
});
