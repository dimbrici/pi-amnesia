// @ts-nocheck -- ported from yet-another-harness PR #16 (node:test -> vitest).
import { test } from "vitest";
import assert from "node:assert/strict";
import { compress } from "../src/guard/compress/listing.js";

function fileLines(dir, count, prefix = "f") {
  const out = [];
  for (let i = 0; i < count; i++) out.push(`${dir}/${prefix}${i}.ts`);
  return out;
}

function grepLines(file, count) {
  const out = [];
  for (let i = 1; i <= count; i++) out.push(`${file}:${i}:row ${i}`);
  return out;
}

// grep -C style output: per match, one context line before and one after;
// groups separated by "--". Match line numbers are 2, 5, 8, ...
function grepWithContext(file, count) {
  const out = [];
  for (let i = 0; i < count; i++) {
    if (i > 0) out.push("--");
    const n = 3 * i + 2;
    out.push(`${file}-${n - 1}-before ${i}`, `${file}:${n}:hit ${i}`, `${file}-${n + 1}-after ${i}`);
  }
  return out;
}

test("text under 40 non-empty lines is returned unchanged", () => {
  const lines = fileLines("src", 39);
  const input = lines.join("\n") + "\n";
  assert.equal(compress(input), input);
});

test("blank lines do not count toward the 40-line minimum", () => {
  const input = [...fileLines("src", 30), ...Array(20).fill("")].join("\n");
  assert.equal(compress(input), input);
});

test("40 non-empty lines are compressed", () => {
  const input = fileLines("src", 40).join("\n");
  assert.notEqual(compress(input), input);
});

test("path listing is grouped by directory with counts and +N", () => {
  const input = [...fileLines("src", 7), ...fileLines("lib", 33, "x")].join("\n");
  const lines = compress(input).split("\n");
  assert.equal(lines[0], "src/ (7 files: f0.ts, f1.ts, f2.ts, f3.ts, f4.ts, +2)");
  assert.equal(lines[1], "lib/ (33 files: x0.ts, x1.ts, x2.ts, x3.ts, x4.ts, +28)");
  assert.equal(lines[2], "(40 lines summarised)");
  assert.equal(lines.length, 3);
});

test("a directory with exactly 5 files has no +N suffix", () => {
  const input = [...fileLines("a", 5, "a"), ...fileLines("b", 35, "b")].join("\n");
  assert.equal(compress(input).split("\n")[0], "a/ (5 files: a0.ts, a1.ts, a2.ts, a3.ts, a4.ts)");
});

test("files at the root of a bare name are grouped under ./", () => {
  const input = [...Array(20).fill(0).map((_, i) => `f${i}.ts`), ...fileLines("d", 20)].join("\n");
  const lines = compress(input).split("\n");
  assert.equal(lines[0], "./ (20 files: f0.ts, f1.ts, f2.ts, f3.ts, f4.ts, +15)");
  assert.equal(lines[1], "d/ (20 files: f0.ts, f1.ts, f2.ts, f3.ts, f4.ts, +15)");
});

test("non-path lines are kept after directories and capped at 20 with a count", () => {
  const input = [...fileLines("a", 45), ...Array.from({ length: 25 }, (_, i) => `note ${i} here`)].join("\n");
  const lines = compress(input).split("\n");
  assert.equal(lines[0], "a/ (45 files: f0.ts, f1.ts, f2.ts, f3.ts, f4.ts, +40)");
  assert.equal(lines[1], "note 0 here");
  assert.equal(lines[20], "note 19 here");
  assert.equal(lines[21], "… 5 more lines …");
  assert.equal(lines[22], "(70 lines summarised)");
  assert.equal(lines.length, 23);
});

test("non-path lines under the cap pass through unchanged without a marker", () => {
  const notes = ["total 48", "drwxr-xr-x  5 user staff 160 Jan 1 ."];
  const input = [...fileLines("a", 40), ...notes].join("\n");
  const lines = compress(input).split("\n");
  assert.deepEqual(lines.slice(1, -1), notes);
  assert.equal(lines.at(-1), "(42 lines summarised)");
  assert.ok(!lines.some((l) => l.includes("more lines")));
});

test("more than 60 directories keep the first 40 and last 10 with a marker", () => {
  const input = Array.from({ length: 70 }, (_, i) => `d${i}/x.ts`).join("\n");
  const lines = compress(input).split("\n");
  assert.equal(lines.length, 52);
  assert.equal(lines[0], "d0/ (1 files: x.ts)");
  assert.equal(lines[39], "d39/ (1 files: x.ts)");
  assert.equal(lines[40], "… 20 more directories …");
  assert.equal(lines[41], "d60/ (1 files: x.ts)");
  assert.equal(lines[50], "d69/ (1 files: x.ts)");
  assert.equal(lines[51], "(70 lines summarised)");
});

test("directory entries ending in slash are listed per parent as dirs, never as an empty files group", () => {
  const input = ["src/", "lib/", "docs/", "src/app/", "src/util/", ...fileLines("d", 35)].join("\n");
  const lines = compress(input).split("\n");
  assert.equal(lines[0], "./ (dirs: src/, lib/, docs/)");
  assert.equal(lines[1], "src/ (dirs: app/, util/)");
  assert.ok(lines[2].startsWith("d/ (35 files:"));
  assert.equal(lines[3], "(40 lines summarised)");
  assert.equal(lines.length, 4);
  assert.ok(!lines.some((l) => l.includes("files: )")));
});

test("more than five directory entries under one parent show +N", () => {
  const input = [...Array.from({ length: 8 }, (_, i) => `d${i}/`), ...fileLines("x", 32)].join("\n");
  const lines = compress(input).split("\n");
  assert.equal(lines[0], "./ (dirs: d0/, d1/, d2/, d3/, d4/, +3)");
  assert.ok(lines[1].startsWith("x/ (32 files:"));
});

test("grep output is grouped by file with line numbers and first 3 matches", () => {
  const input = [...grepLines("src/a.ts", 42), "--"].join("\n");
  const lines = compress(input).split("\n");
  assert.equal(lines[0], "src/a.ts: 42 matches (L1, L2, L3, L4, L5, L6, L7, L8, L9, L10, …)");
  assert.deepEqual(lines.slice(1, 4), ["  L1: row 1", "  L2: row 2", "  L3: row 3"]);
  assert.equal(lines[4], "42 matches in 1 files");
  assert.equal(lines[5], "(43 lines summarised)");
  assert.equal(lines.length, 6);
});

test("grep header lists up to 10 line numbers without ellipsis when there are exactly 10", () => {
  const input = [...grepLines("src/a.ts", 10), ...grepLines("lib/b.ts", 30)].join("\n");
  const lines = compress(input).split("\n");
  assert.equal(lines[0], "src/a.ts: 10 matches (L1, L2, L3, L4, L5, L6, L7, L8, L9, L10)");
});

test("grep match content is truncated to 200 characters", () => {
  const input = ["a.ts:1:" + "x".repeat(300), ...grepLines("b.ts", 39)].join("\n");
  const lines = compress(input).split("\n");
  assert.equal(lines[1], `  L1: ${"x".repeat(200)}`);
});

test("grep output with more than 60 files keeps first 40 and last 10 with a marker", () => {
  const input = Array.from({ length: 70 }, (_, i) => `f${i}.ts:1:hit`).join("\n");
  const lines = compress(input).split("\n");
  assert.equal(lines.length, 103);
  assert.equal(lines[0], "f0.ts: 1 matches (L1)");
  assert.equal(lines[80], "… 20 more files …");
  assert.ok(lines[81].startsWith("f60.ts: 1 matches"));
  assert.ok(lines[99].startsWith("f69.ts: 1 matches"));
  assert.equal(lines[101], "70 matches in 70 files");
  assert.equal(lines[102], "(70 lines summarised)");
});

test("grep switches on at 60 percent matching lines, inclusive", () => {
  const input = [...grepLines("src/a.ts", 24), ...Array(16).fill("note here x")].join("\n");
  const lines = compress(input).split("\n");
  assert.equal(lines[4], "24 matches in 1 files");
  assert.equal(lines.at(-1), "(40 lines summarised)");
  // Non-matching lines are notices: first 10 kept verbatim, the rest counted.
  assert.equal(lines.filter((l) => l === "note here x").length, 10);
  assert.equal(lines.at(-2), "… 6 more lines …");
});

test("below 60 percent matching lines uses path mode", () => {
  const input = [
    ...Array.from({ length: 20 }, (_, i) => `f${i}.ts:${i + 1}:hit`),
    ...fileLines("d", 20, "p"),
  ].join("\n");
  const out = compress(input);
  assert.ok(!out.includes(" matches in "));
  assert.ok(out.split("\n").some((l) => l.startsWith("d/ (20 files:")));
});

test("grep and path output are interleaved in first-seen order for files", () => {
  const input = Array.from({ length: 20 }, (_, i) => [`b.ts:${i + 1}:x`, `a.ts:${i + 1}:x`]).flat().join("\n");
  const lines = compress(input).split("\n");
  assert.ok(lines[0].startsWith("b.ts: 20 matches"));
  assert.ok(lines[4].startsWith("a.ts: 20 matches"));
  assert.equal(lines.at(-2), "40 matches in 2 files");
  assert.equal(lines.at(-1), "(40 lines summarised)");
});

test("grep -C context lines are counted per file in the header, not shown, and -- is dropped", () => {
  const input = grepWithContext("src/a.ts", 20).join("\n");
  const lines = compress(input).split("\n");
  assert.equal(
    lines[0],
    "src/a.ts: 20 matches (L2, L5, L8, L11, L14, L17, L20, L23, L26, L29, …), 40 context lines",
  );
  assert.deepEqual(lines.slice(1, 4), ["  L2: hit 0", "  L5: hit 1", "  L8: hit 2"]);
  assert.equal(lines[4], "20 matches in 1 files");
  assert.equal(lines[5], "(79 lines summarised)");
  assert.equal(lines.length, 6);
  assert.ok(!lines.some((l) => l.includes("before") || l.includes("after")));
  assert.ok(!lines.includes("--"));
});

test("grep -C context lines are matched to their file even when the file name contains hyphens", () => {
  const input = [
    ...grepLines("lib/b.ts", 40),
    "my-dir-2-file.ts:5:hit",
    "my-dir-2-file.ts-4-ctx",
    "my-dir-2-file.ts-6-ctx",
  ].join("\n");
  const lines = compress(input).split("\n");
  assert.equal(
    lines.find((l) => l.startsWith("my-dir-2-file.ts: ")),
    "my-dir-2-file.ts: 1 matches (L5), 2 context lines",
  );
  assert.ok(!lines.some((l) => l.startsWith("my-dir: ")));
});

test("grep notices are kept verbatim at the end, capped at 10 with a count", () => {
  const notes = Array.from({ length: 12 }, (_, i) => `note ${i} here`);
  const input = [...grepLines("src/a.ts", 30), ...notes].join("\n");
  const lines = compress(input).split("\n");
  assert.equal(lines[4], "30 matches in 1 files");
  assert.deepEqual(lines.slice(5, 15), notes.slice(0, 10));
  assert.equal(lines[15], "… 2 more lines …");
  assert.equal(lines[16], "(42 lines summarised)");
  assert.equal(lines.length, 17);
});

test("grep notices such as truncation or limit messages are kept after the totals", () => {
  const input = [...grepLines("src/a.ts", 38), "Results truncated", "(results limited to 100)"].join("\n");
  const lines = compress(input).split("\n");
  assert.deepEqual(lines.slice(-4), [
    "38 matches in 1 files",
    "Results truncated",
    "(results limited to 100)",
    "(40 lines summarised)",
  ]);
});

test("grep context from a file with no match line is treated as a notice", () => {
  const input = [...grepLines("lib/b.ts", 40), "zzz.ts-3-stray"].join("\n");
  const lines = compress(input).split("\n");
  assert.equal(lines.at(-2), "zzz.ts-3-stray");
  assert.equal(lines.at(-1), "(41 lines summarised)");
});

test("directory output preserves first-seen order", () => {
  const input = Array.from({ length: 15 }, (_, i) => [`zeta/z${i}`, `alpha/a${i}`, `mid/m${i}`]).flat().join("\n");
  const lines = compress(input).split("\n");
  assert.ok(lines[0].startsWith("zeta/ (15 files:"));
  assert.ok(lines[1].startsWith("alpha/ (15 files:"));
  assert.ok(lines[2].startsWith("mid/ (15 files:"));
});

test("huge path listing is bounded", () => {
  const input = Array.from({ length: 3000 }, (_, i) => `dir${i}/file.ts`).join("\n");
  const lines = compress(input).split("\n");
  assert.equal(lines.length, 52);
  assert.equal(lines[40], "… 2950 more directories …");
  assert.equal(lines[51], "(3000 lines summarised)");
});

test("huge grep listing is bounded", () => {
  const input = Array.from({ length: 500 }, (_, i) => grepLines(`f${i}.ts`, 5)).flat().join("\n");
  const lines = compress(input).split("\n");
  assert.equal(lines.length, 203);
  assert.equal(lines.at(-2), "2500 matches in 500 files");
  assert.equal(lines.at(-1), "(2500 lines summarised)");
});

test("compression is deterministic", () => {
  const input = [...fileLines("src", 50), ...Array.from({ length: 30 }, (_, i) => `x ${i}`)].join("\n");
  assert.equal(compress(input), compress(input));
});
