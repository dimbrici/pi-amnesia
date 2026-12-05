// @ts-nocheck -- ported untyped from yet-another-harness PR #16 (context-guard); behaviour is pinned by tests/guard-*.test.ts. Typing it is a follow-up.
/**
 * JSON compressor (SmartCrusher-style). Contract: compress(text) returns a shorter
 * summary of `text`, or `text` itself when this compressor does not apply.
 * Pure: no I/O, no globals, deterministic (same input, same output).
 */

const ERROR_KEYS = new Set(['error', 'errors', 'exception', 'failure']);
const STATUS_KEYS = new Set(['status', 'state', 'level']);
const HTTP_CODE_KEYS = new Set(['code', 'status', 'status_code', 'statusCode', 'http_status', 'httpStatus']);
const OK_KEYS = new Set(['ok', 'success', 'passed']);
const EXIT_CODE_KEYS = new Set(['exit_code', 'exitCode', 'returncode', 'return_code', 'rc']);
const BAD_STATUS = /err|fail|fatal|crit|warn|denied|invalid|timeout/i;
const MAX_ODD = 20;

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

// Identifier and time fields vary by design; they are never numeric outliers.
function isIdOrTimeKey(key) {
  return (
    key === 'id' ||
    key === 'uuid' ||
    key.endsWith('_id') ||
    key.endsWith('Id') ||
    key.endsWith('ID') ||
    key === 'ts' ||
    key === 'time' ||
    key === 'timestamp' ||
    key.endsWith('_at') ||
    key.endsWith('At')
  );
}

// Error-type signal from one field. Returns true when this field marks the record as an error.
function isErrorSignal(key, v) {
  if (ERROR_KEYS.has(key)) return Boolean(v);
  if (STATUS_KEYS.has(key) && typeof v === 'string' && BAD_STATUS.test(v)) return true;
  if (HTTP_CODE_KEYS.has(key) && typeof v === 'number' && v >= 400) return true;
  if (OK_KEYS.has(key) && v === false) return true;
  if (EXIT_CODE_KEYS.has(key) && typeof v === 'number' && v !== 0) return true;
  return false;
}

function typeName(v) {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  return typeof v;
}

function valueOf(obj, key) {
  return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

function percentile(sorted, q) {
  return sorted[Math.floor(q * (sorted.length - 1))];
}

function round3(x) {
  return Math.round(x * 1000) / 1000;
}

function compressRecords(arr) {
  const n = arr.length;
  const items = arr.map((item, i) => [i, item]).filter(([, item]) => isPlainObject(item));

  // Schema: every key seen, with the sorted, deduplicated types it held.
  // Record keys are arbitrary (even "__proto__"), so keyed output uses null-prototype objects or Maps.
  const typeSets = new Map();
  const nonNull = new Map();
  const numeric = new Map();
  for (const [, item] of items) {
    for (const key of Object.keys(item)) {
      const v = item[key];
      if (!typeSets.has(key)) {
        typeSets.set(key, new Set());
        nonNull.set(key, 0);
        numeric.set(key, []);
      }
      typeSets.get(key).add(typeName(v));
      if (v !== null) nonNull.set(key, nonNull.get(key) + 1);
      if (typeof v === 'number') numeric.get(key).push(v);
    }
  }
  const schema = Object.create(null);
  for (const [key, types] of typeSets) {
    schema[key] = [...types].sort();
  }

  // Numeric bounds for keys that are numeric in >= 90% of items (and >= 20 items).
  // Id and time keys are excluded from outlier checks.
  const bounds = new Map();
  if (n >= 20) {
    for (const [key, nums] of numeric) {
      if (isIdOrTimeKey(key)) continue;
      if (nums.length / n >= 0.9) {
        const sorted = [...nums].sort((a, b) => a - b);
        bounds.set(key, [percentile(sorted, 0.01), percentile(sorted, 0.99)]);
      }
    }
  }

  // Candidate odd items, by priority: error-type, then null anomaly, then numeric outlier.
  // Each group is filled in ascending index order because items are visited in order.
  const errorItems = [];
  const nullItems = [];
  const outlierItems = [];
  for (const [i, item] of items) {
    let errorish = false;
    let outlier = false;
    for (const key of Object.keys(item)) {
      const v = item[key];
      if (isErrorSignal(key, v)) errorish = true;
      if (bounds.has(key) && typeof v === 'number') {
        const [lo, hi] = bounds.get(key);
        if (v < lo || v > hi) outlier = true;
      }
    }
    let nullish = false;
    for (const key of nonNull.keys()) {
      const present = valueOf(item, key);
      if (nonNull.get(key) / items.length >= 0.9 && (present === undefined || present === null)) {
        nullish = true;
      }
    }
    if (errorish) errorItems.push(i);
    else if (nullish) nullItems.push(i);
    else if (outlier) outlierItems.push(i);
  }

  // Keep first 3, last 2, and up to 20 odd items in priority order.
  const edges = new Set([0, 1, 2, n - 2, n - 1].filter((i) => i >= 0 && i < n));
  const keep = new Set(edges);
  let oddKept = 0;
  for (const i of [...errorItems, ...nullItems, ...outlierItems]) {
    if (edges.has(i)) continue;
    if (oddKept >= MAX_ODD) break;
    keep.add(i);
    oddKept++;
  }
  const indices = [...keep].sort((a, b) => a - b);

  // Stats: numeric min/max/mean; top-5 values for low-cardinality string keys.
  const numericStats = Object.create(null);
  const top = Object.create(null);
  for (const [key, nums] of numeric) {
    if (nums.length === 0) continue;
    let sum = 0;
    let min = Infinity;
    let max = -Infinity;
    for (const x of nums) {
      sum += x;
      if (x < min) min = x;
      if (x > max) max = x;
    }
    numericStats[key] = { min, max, mean: round3(sum / nums.length) };
  }
  for (const key of typeSets.keys()) {
    const counts = new Map();
    for (const [, item] of items) {
      const v = valueOf(item, key);
      if (typeof v === 'string') counts.set(v, (counts.get(v) ?? 0) + 1);
    }
    if (counts.size === 0 || counts.size > 20) continue;
    top[key] = [...counts]
      .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
      .slice(0, 5);
  }

  const kept = indices.map((i) => {
    const item = arr[i];
    const walked = walk(item);
    return isPlainObject(item) ? { __index: i, ...walked } : { __index: i, __value: walked };
  });

  return {
    __compressed_array: true,
    __schema: schema,
    __stats: { count: n, numeric: numericStats, top },
    __kept: kept,
    __omitted: n - kept.length,
  };
}

function walk(value) {
  if (Array.isArray(value)) {
    const n = value.length;
    if (n > 10 && value.filter(isPlainObject).length / n >= 0.8) {
      return compressRecords(value);
    }
    if (n > 30) {
      return [
        ...value.slice(0, 10).map(walk),
        `… ${n - 15} more items …`,
        ...value.slice(-5).map(walk),
      ];
    }
    return value.map(walk);
  }
  if (isPlainObject(value)) {
    return Object.fromEntries(Object.keys(value).map((k) => [k, walk(value[k])]));
  }
  if (typeof value === 'string' && value.length > 500) {
    return value.slice(0, 300) + `…[${value.length} chars]…` + value.slice(-100);
  }
  return value;
}

export function compress(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return text;
  }
  const out = JSON.stringify(walk(parsed));
  return out.length < text.length ? out : text;
}
