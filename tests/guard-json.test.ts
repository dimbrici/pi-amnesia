// @ts-nocheck -- ported from yet-another-harness PR #16 (node:test -> vitest).
import { test } from "vitest";
import assert from 'node:assert/strict';
import { compress } from '../src/guard/compress/json.js';

// Test data helpers. Values are chosen so that no item is an accidental
// "odd" item unless a test deliberately makes it one.
function records(n) {
  const out = [];
  for (let i = 0; i < n; i++) {
    out.push({
      id: `rec-${i}`,
      status: i % 3 === 0 ? 'ok' : 'active',
      latency: 100 + (i % 7),
      owner: 'team-a',
    });
  }
  return out;
}

const json = (v) => JSON.stringify(v);

test('invalid JSON is returned unchanged', () => {
  for (const text of ['{not json', '', 'undefined', '[1,2,']) {
    assert.equal(compress(text), text);
  }
});

test('small JSON keeps its structure', () => {
  const pretty = '{\n  "a": 1,\n  "b": [1, 2, "x"],\n  "c": {"d": null}\n}';
  const out = compress(pretty);
  assert.deepEqual(JSON.parse(out), JSON.parse(pretty));
});

test('a 10-element record array is not compressed', () => {
  const input = json(records(10));
  assert.deepEqual(JSON.parse(compress(input)), JSON.parse(input));
});

test('500-record array becomes schema/stats/kept with first 3 and last 2', () => {
  const input = json(records(500));
  const out = JSON.parse(compress(input));

  assert.equal(out.__compressed_array, true);
  assert.deepEqual(out.__schema, {
    id: ['string'],
    status: ['string'],
    latency: ['number'],
    owner: ['string'],
  });
  assert.equal(out.__stats.count, 500);
  assert.deepEqual(out.__stats.numeric.latency, { min: 100, max: 106, mean: 102.988 });
  assert.deepEqual(out.__stats.top.status, [
    ['active', 333],
    ['ok', 167],
  ]);
  assert.equal(out.__stats.top.id, undefined, 'top is only for low-cardinality string keys');

  const indices = out.__kept.map((k) => k.__index);
  assert.deepEqual(indices, [0, 1, 2, 498, 499]);
  assert.equal(out.__kept[0].id, 'rec-0');
  assert.equal(out.__kept[4].id, 'rec-499');
  assert.equal(out.__omitted, 495);
});

test('error and failed-status items are kept with their original __index', () => {
  const rows = records(500);
  rows[100].error = 'boom';
  rows[250].status = 'failed';
  rows[400].status = 'ERROR';
  const out = JSON.parse(compress(json(rows)));

  const indices = out.__kept.map((k) => k.__index);
  assert.deepEqual(indices, [0, 1, 2, 100, 250, 400, 498, 499]);
  assert.equal(out.__kept.find((k) => k.__index === 100).error, 'boom');
  assert.equal(out.__kept.find((k) => k.__index === 250).status, 'failed');
  assert.equal(out.__kept.find((k) => k.__index === 400).status, 'ERROR');
  assert.equal(out.__omitted, 492);
  assert.deepEqual(out.__schema.error, ['string']);
});

test('a null value on a key that is almost always present is kept', () => {
  const rows = records(500);
  rows[300].owner = null;
  const out = JSON.parse(compress(json(rows)));

  assert.deepEqual(out.__kept.map((k) => k.__index), [0, 1, 2, 300, 498, 499]);
  assert.equal(out.__kept.find((k) => k.__index === 300).owner, null);
  assert.deepEqual(out.__schema.owner, ['null', 'string']);
});

test('a numeric outlier is kept', () => {
  const rows = records(500);
  rows[350].latency = 99999;
  const out = JSON.parse(compress(json(rows)));

  assert.deepEqual(out.__kept.map((k) => k.__index), [0, 1, 2, 350, 498, 499]);
  assert.equal(out.__kept.find((k) => k.__index === 350).latency, 99999);
  assert.equal(out.__stats.numeric.latency.max, 99999);
});

test('nested record arrays inside an object are compressed, siblings untouched', () => {
  const input = json({ meta: { ok: true, note: 'keep me' }, data: records(500) });
  const out = JSON.parse(compress(input));

  assert.deepEqual(out.meta, { ok: true, note: 'keep me' });
  assert.equal(out.data.__compressed_array, true);
  assert.equal(out.data.__stats.count, 500);
});

test('long scalar arrays are shortened to first 10, marker, last 5', () => {
  const arr = Array.from({ length: 100 }, (_, i) => i);
  const out = JSON.parse(compress(json({ nums: arr })));

  assert.equal(out.nums.length, 16);
  assert.deepEqual(out.nums.slice(0, 10), arr.slice(0, 10));
  assert.equal(out.nums[10], '… 85 more items …');
  assert.deepEqual(out.nums.slice(11), arr.slice(95));
});

test('scalar arrays of 30 items or fewer are not shortened', () => {
  const arr = Array.from({ length: 30 }, (_, i) => `v${i}`);
  const input = json({ vals: arr });
  assert.deepEqual(JSON.parse(compress(input)), JSON.parse(input));
});

test('long strings are shortened to first 300, marker, last 100', () => {
  const big = 'a'.repeat(150) + 'b'.repeat(850);
  const out = JSON.parse(compress(json({ body: big })));

  assert.equal(out.body, big.slice(0, 300) + '…[1000 chars]…' + big.slice(-100));
});

test('strings of 500 characters or fewer are unchanged', () => {
  const s = 'z'.repeat(500);
  const out = JSON.parse(compress(json({ body: s, other: 'x'.repeat(2000) })));
  assert.equal(out.body, s);
});

test('output always parses as JSON', () => {
  const input = json({ rows: records(500), long: 'q'.repeat(2000), nums: Array.from({ length: 50 }, (_, i) => i) });
  assert.doesNotThrow(() => JSON.parse(compress(input)));
});

test('compress is deterministic', () => {
  const rows = records(500);
  rows[100].error = 'boom';
  rows[350].latency = 99999;
  const input = json(rows);
  assert.equal(compress(input), compress(input));
});

test('500-record input compresses to well under 20% of its size', () => {
  const input = json(records(500));
  const out = compress(input);
  assert.ok(out.length < input.length * 0.2, `got ${out.length} of ${input.length}`);
});

test('output that is not shorter than the input returns the input text', () => {
  const input = '[1,2,3]';
  assert.equal(compress(input), input);
});

const keptIndices = (text) => JSON.parse(compress(text)).__kept.map((k) => k.__index);

test('numeric status codes >= 400 are odd, 2xx codes are not', () => {
  const rows = records(500);
  rows[200].code = 500;
  rows[201].code = 200;
  assert.deepEqual(keptIndices(json(rows)), [0, 1, 2, 200, 498, 499]);
});

test('ok, success and passed set to false are odd, true is not', () => {
  const rows = records(500);
  rows[150].ok = false;
  rows[151].ok = true;
  rows[152].success = false;
  rows[153].passed = false;
  assert.deepEqual(keptIndices(json(rows)), [0, 1, 2, 150, 152, 153, 498, 499]);
});

test('non-zero exit codes are odd, zero is not', () => {
  // exit_code present on 80% of rows, so numeric bounds do not apply and only the rule can flag 77.
  const rows = records(500);
  rows.forEach((r, i) => {
    if (i % 5 !== 0) r.exit_code = 0;
  });
  rows[77].exit_code = 1;
  rows[78].rc = 0;
  assert.deepEqual(keptIndices(json(rows)), [0, 1, 2, 77, 498, 499]);
});

test('error keys are odd only when truthy', () => {
  const rows = records(500);
  rows[60].error = false;
  rows[61].error = '';
  rows[62].error = 0;
  rows[63].error = null;
  assert.deepEqual(keptIndices(json(rows)), [0, 1, 2, 498, 499]);
});

test('error-type items fill the odd cap before null and numeric outliers', () => {
  // 3000 records so that a single outlier beyond the 99th percentile is possible.
  const build = (withErrors) => {
    const rows = records(3000);
    for (let k = 0; k < 30; k++) rows[10 + k].latency = 10000 + k;
    if (withErrors) for (let k = 0; k < 25; k++) rows[100 + k].error = 'boom';
    return json(rows);
  };
  const outlierOnly = [0, 1, 2, ...Array.from({ length: 20 }, (_, k) => 10 + k), 2998, 2999];
  const errorsWin = [0, 1, 2, ...Array.from({ length: 20 }, (_, k) => 100 + k), 2998, 2999];
  assert.deepEqual(keptIndices(build(false)), outlierOnly, 'control: outliers alone fill the cap');
  assert.deepEqual(keptIndices(build(true)), errorsWin);
});

test('numeric id and timestamp fields are not treated as outliers', () => {
  const rows = records(500);
  rows.forEach((r, i) => {
    r.id = 1000 + i;
    r.user_id = 5000 + i;
    r.ts = 1700000000 + i;
    r.created_at = 2000 + i;
  });
  assert.deepEqual(keptIndices(json(rows)), [0, 1, 2, 498, 499]);
});

test('a record key named __proto__ is kept in __schema and __stats.top', () => {
  const rows = records(500);
  for (const r of rows) {
    Object.defineProperty(r, '__proto__', { value: 'p', enumerable: true, writable: true, configurable: true });
  }
  const out = JSON.parse(compress(json(rows)));
  assert.equal(out.__compressed_array, true);
  assert.deepEqual(Object.keys(out.__schema), ['id', 'status', 'latency', 'owner', '__proto__']);
  assert.deepEqual(Object.getOwnPropertyDescriptor(out.__schema, '__proto__').value, ['string']);
  assert.deepEqual(Object.getOwnPropertyDescriptor(out.__stats.top, '__proto__').value, [['p', 500]]);
});
