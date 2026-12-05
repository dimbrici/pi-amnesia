// @ts-nocheck -- ported from yet-another-harness PR #16 (node:test -> vitest).
import assert from "node:assert/strict";
import { describe, it } from "vitest";

import { compress } from "../src/guard/compress/code.js";

const JS_FILE = [
  'import fs from "node:fs";',
  'import { join } from "node:path";',
  "",
  "export function readConfig(path) {",
  "  if (path) {",
  "    return fs.readFileSync(join(path));",
  "  }",
  "}",
  "",
  "export class Store {",
  "  constructor(root) {",
  "    this.root = root;",
  "  }",
  "",
  "  async load(key) {",
  "    return key;",
  "  }",
  "}",
  ...Array.from({ length: 66 }, () => "  work();"),
  "export const make = (x) => {",
  "  return x;",
  "};",
];

const PY_FILE = [
  "import os",
  "from typing import List",
  "",
  "class Repo:",
  "    def __init__(self, root):",
  "        self.root = root",
  "",
  "    @property",
  "    def name(self):",
  "        return self.root",
  "",
  "def scan(path: str) -> List:",
  "    return os.listdir(path)",
  ...Array.from({ length: 67 }, (_, i) => `CONST_${i + 14} = ${i + 14}`),
];

describe("compress (code outline)", () => {
  it("returns text unchanged when it has fewer than 80 lines", () => {
    const text = Array.from({ length: 79 }, (_, i) => `export function f${i}() {}`).join("\n");
    assert.equal(compress(text), text);
  });

  it("outlines a JS/TS file keeping functions, classes, methods and exports with original line numbers", () => {
    const out = compress(JS_FILE.join("\n"));
    assert.equal(
      out,
      [
        "outline of 87 lines (kept 5 signature lines)",
        "imports: 2 (L1-L2)",
        "L4: export function readConfig(path) {",
        "  … 5 lines",
        "L10: export class Store {",
        "L11:   constructor(root) {",
        "  … 3 lines",
        "L15:   async load(key) {",
        "  … 69 lines",
        "L85: export const make = (x) => {",
      ].join("\n"),
    );
  });

  it("outlines Python def and class, keeps decorators attached to defs", () => {
    const out = compress(PY_FILE.join("\n"));
    assert.equal(
      out,
      [
        "outline of 80 lines (kept 4 signature lines)",
        "imports: 2 (L1-L2)",
        "L4: class Repo:",
        "L5:     def __init__(self, root):",
        "  … 2 lines",
        "L8:     @property",
        "L9:     def name(self):",
        "  … 2 lines",
        "L12: def scan(path: str) -> List:",
      ].join("\n"),
    );
  });

  it("uses the line numbers of read-tool prefixes instead of array position", () => {
    const prefixed = JS_FILE.map((line, i) => `${String(i + 101).padStart(6)}\t${line}`).join("\n");
    const out = compress(prefixed);
    assert.equal(
      out,
      [
        "outline of 87 lines (kept 5 signature lines)",
        "imports: 2 (L101-L102)",
        "L104: export function readConfig(path) {",
        "  … 5 lines",
        "L110: export class Store {",
        "L111:   constructor(root) {",
        "  … 3 lines",
        "L115:   async load(key) {",
        "  … 69 lines",
        "L185: export const make = (x) => {",
      ].join("\n"),
    );
    assert.ok(!out.includes("\t"), "read-tool prefix must be stripped from output");
  });

  it("summarises imports once as a count and range, never listing them", () => {
    const text = [
      'import a from "a";',
      'import b from "b";',
      'import c from "c";',
      "",
      "export function f(x) {",
      "  return x;",
      "}",
      ...Array.from({ length: 73 }, () => "  work();"),
    ].join("\n");
    const out = compress(text);
    assert.equal(
      out,
      [
        "outline of 80 lines (kept 1 signature lines)",
        "imports: 3 (L1-L3)",
        "L5: export function f(x) {",
      ].join("\n"),
    );
  });

  it("keeps TODO, FIXME comments and gap-marks what is skipped between them", () => {
    const text = [
      "export function run(x) {",
      "  // TODO: validate x",
      "  return x;",
      "  // plain comment",
      "  // FIXME handle null",
      "}",
      ...Array.from({ length: 74 }, () => "  work();"),
    ].join("\n");
    assert.equal(
      compress(text),
      [
        "outline of 80 lines (kept 1 signature lines)",
        "L1: export function run(x) {",
        "L2:   // TODO: validate x",
        "  … 2 lines",
        "L5:   // FIXME handle null",
      ].join("\n"),
    );
  });

  it("keeps a shebang on line 1", () => {
    const text = [
      "#!/usr/bin/env node",
      "export function main() {",
      "  run();",
      "}",
      ...Array.from({ length: 76 }, () => "  work();"),
    ].join("\n");
    assert.equal(
      compress(text),
      [
        "outline of 80 lines (kept 1 signature lines)",
        "L1: #!/usr/bin/env node",
        "L2: export function main() {",
      ].join("\n"),
    );
  });

  it("keeps a decorator only when it sits directly above a kept signature", () => {
    const text = [
      "@orphan()",
      "const v = 1;",
      "@tracked()",
      "export function tracked(a) {",
      "}",
      ...Array.from({ length: 75 }, () => "  work();"),
    ].join("\n");
    assert.equal(
      compress(text),
      [
        "outline of 80 lines (kept 1 signature lines)",
        "L3: @tracked()",
        "L4: export function tracked(a) {",
      ].join("\n"),
    );
  });

  it("trims trailing whitespace and cuts kept lines to 160 characters", () => {
    const sig = `export function long(${"a, ".repeat(100)}z) {`;
    const text = [sig, ...Array.from({ length: 79 }, () => "  work();")].join("\n");
    const lines = compress(text).split("\n");
    assert.equal(lines[1], `L1: ${sig.slice(0, 160)}`);
  });

  it("falls back to head and tail when no signature is recognised", () => {
    const text = Array.from({ length: 100 }, (_, i) => `plain prose line ${i + 1}`).join("\n");
    const expected = [
      ...Array.from({ length: 40 }, (_, i) => `L${i + 1}: plain prose line ${i + 1}`),
      "  … 40 lines",
      ...Array.from({ length: 20 }, (_, i) => `L${i + 81}: plain prose line ${i + 81}`),
    ].join("\n");
    assert.equal(compress(text), expected);
  });

  it("is deterministic for the same input", () => {
    const big = Array.from({ length: 300 }, (_, i) => [`export function f${i}(a) {`, "  return a;", "}"]).flat();
    const text = big.join("\n");
    const first = compress(text);
    assert.equal(compress(text), first);
    const js = JS_FILE.join("\n");
    assert.equal(compress(js), compress(js));
  });

  it("bounds the output of a very large file to the first 200 and last 50 signatures", () => {
    const text = Array.from({ length: 2000 }, (_, i) => [`export function f${i}(a) {`, "  return a;", "}"])
      .flat()
      .join("\n");
    const lines = compress(text).split("\n");
    // 1 header + 250 kept signatures + 249 gap markers (one per gap, including the big jump).
    assert.equal(lines.length, 500);
    assert.ok(lines.length < 6000 / 10, "output must stay far below the input size");
    assert.equal(lines[0], "outline of 6000 lines (kept 2000 signature lines)");
    assert.equal(lines[1], "L1: export function f0(a) {");
    assert.equal(lines.filter((line) => line === "  … 5252 lines").length, 1);
    assert.equal(lines[lines.length - 1], "L5998: export function f1999(a) {");
  });
});
