// @ts-nocheck -- ported from yet-another-harness PR #16 (node:test -> vitest).
import assert from "node:assert/strict";
import { describe, it } from "vitest";

import { compress } from "../src/guard/compress/log.js";

// Digit-free, distinct labels so the default digit normalisation does not merge lines.
const L = (i) => String(i).replace(/\d/g, (d) => "abcdefghij"[d]);
const plain = (n) => Array.from({ length: n }, (_, i) => `task ${L(i)} ok`);
const gap = (n) => `… ${n} lines …`;
const range = (lines, from, to) => lines.slice(from, to + 1);
const join = (lines) => lines.join("\n");

describe("compress: short input", () => {
  it("returns text unchanged when it has fewer than 60 lines", () => {
    const text = join(plain(59));
    assert.equal(compress(text), text);
  });

  it("compresses once the input reaches 60 lines", () => {
    const out = compress(join(plain(60)));
    assert.notEqual(out, join(plain(60)));
    assert.ok(out.includes(gap(15)));
  });
});

describe("compress: error context and head/tail", () => {
  it("keeps head, tail and every error line with ±2 lines of context, with exact gaps", () => {
    const lines = plain(100);
    lines[20] = "Traceback (most recent call last):";
    lines[50] = "error: boom";
    const expected = [
      ...range(lines, 0, 14),
      gap(3), // skipped 15..17
      ...range(lines, 18, 22), // error at 20 ±2
      gap(25), // skipped 23..47
      ...range(lines, 48, 52), // error at 50 ±2
      gap(17), // skipped 53..69
      ...range(lines, 70, 99), // last 30
    ];
    assert.equal(compress(join(lines)), join(expected));
  });

  it("recognises the other error markers", () => {
    const markers = ["✖ bad test", "✗ bad test", "not ok 3 - parse", "exit code 2", "    at foo (x.js:1:2)", "panic: oops", "fatal: repo", "FAILED here"];
    const lines = plain(100);
    const positions = [25, 35, 45, 55, 65];
    markers.slice(0, 5).forEach((m, k) => (lines[positions[k]] = m));
    lines[5] = markers[5];
    lines[90] = markers[6];
    lines[95] = markers[7];
    const out = compress(join(lines));
    for (const m of markers) assert.ok(out.includes(m), `missing ${m}`);
  });
});

describe("compress: collapse of repeated lines", () => {
  it("collapses lines that differ only in numbers, with ×N and gap counts", () => {
    const lines = Array.from({ length: 100 }, (_, i) => `progress ${i}%`);
    assert.equal(compress(join(lines)), ["progress 0%  (×15)", gap(55), "progress 70%  (×30)"].join("\n"));
  });

  it("collapses identical consecutive lines", () => {
    const lines = Array.from({ length: 100 }, () => "retrying connection");
    assert.equal(compress(join(lines)), ["retrying connection  (×15)", gap(55), "retrying connection  (×30)"].join("\n"));
  });
});

describe("compress: error lines are never merged unless identical", () => {
  it("keeps error lines that differ only in numbers verbatim (TS2322 example)", () => {
    const lines = plain(100);
    lines[40] = "src/a.ts(10,5): error TS2322";
    lines[41] = "src/a.ts(20,7): error TS2322";
    lines[42] = "src/a.ts(33,9): error TS2322";
    const expected = [
      ...range(lines, 0, 14),
      gap(23), // skipped 15..37
      ...range(lines, 38, 44), // errors at 40..42 ±2
      gap(25), // skipped 45..69
      ...range(lines, 70, 99),
    ];
    const out = compress(join(lines));
    assert.equal(out, join(expected));
    assert.ok(!out.includes("(×"), "error lines with different numbers must not collapse");
  });

  it("still collapses identical error lines with ×N", () => {
    const lines = plain(100);
    for (let i = 40; i <= 44; i++) lines[i] = "error: disk full";
    const expected = [
      ...range(lines, 0, 14),
      gap(23), // skipped 15..37
      ...range(lines, 38, 39),
      "error: disk full  (×5)",
      ...range(lines, 45, 46),
      gap(23), // skipped 47..69
      ...range(lines, 70, 99),
    ];
    assert.equal(compress(join(lines)), join(expected));
  });

  it("treats identical error lines that differ only in trailing whitespace as identical", () => {
    const lines = plain(100);
    lines[40] = "FAIL test 3";
    lines[41] = "FAIL test 3   ";
    lines[42] = "FAIL test 3";
    const out = compress(join(lines));
    assert.ok(out.includes("FAIL test 3  (×3)"), out);
  });

  it("still collapses non-error progress lines that differ only in numbers", () => {
    const lines = plain(100);
    lines[80] = "progress 12%";
    lines[81] = "progress 13%";
    lines[82] = "progress 14%";
    const expected = [
      ...range(lines, 0, 14),
      gap(55), // skipped 15..69
      ...range(lines, 70, 79),
      "progress 12%  (×3)",
      ...range(lines, 83, 99),
    ];
    assert.equal(compress(join(lines)), join(expected));
  });
});

describe("compress: determinism and size", () => {
  const log = Array.from({ length: 2000 }, (_, i) => `step ${L(i)} passed`);
  log[500] = "error: first failure";
  log[1200] = "warning: second";
  log[1900] = "fatal: third";

  it("is deterministic for the same input", () => {
    assert.equal(compress(join(log)), compress(join([...log])));
  });

  it("makes a 2000-line log with 3 errors much shorter and keeps the errors", () => {
    const text = join(log);
    const out = compress(text);
    assert.ok(out.split("\n").length < 100, `too many lines: ${out.split("\n").length}`);
    assert.ok(out.length * 10 < text.length, `too large: ${out.length}`);
    assert.ok(out.includes("error: first failure"));
    assert.ok(out.includes("warning: second"));
    assert.ok(out.includes("fatal: third"));
  });

  it("keeps an error-only log bounded: first 150 and last 150 error lines", () => {
    const lines = Array.from({ length: 5000 }, (_, i) => `error ${L(i)} boom`);
    const out = compress(join(lines));
    const outLines = out.split("\n");
    assert.equal(outLines.length, 301);
    assert.equal(outLines[150], gap(4700));
    assert.equal(outLines[0], "error a boom");
    assert.equal(outLines[300], lines[4999]);
  });
});
