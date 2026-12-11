// @ts-nocheck -- ported untyped from yet-another-harness PR #16 (context-guard); behaviour is pinned by tests/guard-*.test.ts. Typing it is a follow-up.
/**
 * JSON compressor (SmartCrusher-style). Contract: compress(text) returns a shorter
 * summary of `text`, or `text` itself when this compressor does not apply.
 * Pure: no I/O, no globals, deterministic (same input, same output).
 */

const ERROR_KEYS = new Set(["error", "errors", "exception", "failure"]);
const STATUS_KEYS = new Set(["status", "state", "level"]);
const HTTP_CODE_KEYS = new Set(["code", "status", "status_code", "statusCode", "http_status", "httpStatus"]);
const OK_KEYS = new Set(["ok", "success", "passed"]);
const EXIT_CODE_KEYS = new Set(["exit_code", "exitCode", "returncode", "return_code", "rc"]);
const BAD_STATUS = /err|fail|fatal|crit|warn|denied|invalid|timeout/i;
const MAX_ODD = 20;

function isPlainObject(v) {
	return v !== null && typeof v === "object" && !Array.isArray(v);
}

// Identifier and time fields vary by design; they are never numeric outliers.
function isIdOrTimeKey(key) {
	return (
		key === "id" ||
		key === "uuid" ||
		key.endsWith("_id") ||
		key.endsWith("Id") ||
		key.endsWith("ID") ||
		key === "ts" ||
		key === "time" ||
		key === "timestamp" ||
		key.endsWith("_at") ||
		key.endsWith("At")
	);
}

// Error-type signal from one field. Returns true when this field marks the record as an error.
function isErrorSignal(key, v) {
	if (ERROR_KEYS.has(key)) return Boolean(v);
	if (STATUS_KEYS.has(key) && typeof v === "string" && BAD_STATUS.test(v)) return true;
	if (HTTP_CODE_KEYS.has(key) && typeof v === "number" && v >= 400) return true;
	if (OK_KEYS.has(key) && v === false) return true;
	if (EXIT_CODE_KEYS.has(key) && typeof v === "number" && v !== 0) return true;
	return false;
}

function typeName(v) {
	if (v === null) return "null";
	if (Array.isArray(v)) return "array";
	return typeof v;
}

function ownValue(obj, key) {
	return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

function percentile(sorted, q) {
	return sorted[Math.floor(q * (sorted.length - 1))];
}

function round3(x) {
	return Math.round(x * 1000) / 1000;
}

/**
 * Per key over the plain-object items: the types it held, how many values were not null, and its
 * numeric values. Record keys are arbitrary (even "__proto__"), so keyed output uses Maps here.
 */
function collectKeyStats(items) {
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
			if (typeof v === "number") numeric.get(key).push(v);
		}
	}
	return { typeSets, nonNull, numeric };
}

/** Every key seen, with the sorted, deduplicated types it held. Null-prototype, as record keys are arbitrary. */
function buildSchema(typeSets) {
	const schema = Object.create(null);
	for (const [key, types] of typeSets) {
		schema[key] = [...types].sort();
	}
	return schema;
}

/** Numeric bounds (1st and 99th percentile) for keys that are numeric in >= 90% of items, when there are >= 20 items. */
function numericBounds(numeric, n) {
	const bounds = new Map();
	if (n < 20) return bounds;
	for (const [key, nums] of numeric) {
		if (isIdOrTimeKey(key)) continue;
		if (nums.length / n >= 0.9) {
			const sorted = [...nums].sort((a, b) => a - b);
			bounds.set(key, [percentile(sorted, 0.01), percentile(sorted, 0.99)]);
		}
	}
	return bounds;
}

/** True when one field of the item is an error signal. */
function hasErrorSignal(item) {
	return Object.keys(item).some((key) => isErrorSignal(key, item[key]));
}

/** True when one numeric field of the item lies outside its bounds. */
function hasOutlier(item, bounds) {
	return Object.keys(item).some((key) => {
		const v = item[key];
		if (!bounds.has(key) || typeof v !== "number") return false;
		const [lo, hi] = bounds.get(key);
		return v < lo || v > hi;
	});
}

/** True when the item lacks a key that is present (not null) in at least 90% of the items. */
function hasNullAnomaly(item, nonNull, count) {
	for (const key of nonNull.keys()) {
		const present = ownValue(item, key);
		if (nonNull.get(key) / count >= 0.9 && (present === undefined || present === null)) return true;
	}
	return false;
}

/**
 * Odd items by priority: error-type first, then null anomaly, then numeric outlier. Each group is in
 * ascending index order because the items are visited in order.
 */
function oddItemsByPriority(items, nonNull, bounds) {
	const errorItems = [];
	const nullItems = [];
	const outlierItems = [];
	for (const [i, item] of items) {
		if (hasErrorSignal(item)) errorItems.push(i);
		else if (hasNullAnomaly(item, nonNull, items.length)) nullItems.push(i);
		else if (hasOutlier(item, bounds)) outlierItems.push(i);
	}
	return [...errorItems, ...nullItems, ...outlierItems];
}

/** Keeps the first 3 and last 2 items, and up to MAX_ODD odd items in priority order. Ascending indices. */
function keptIndices(n, oddItems) {
	const edges = new Set([0, 1, 2, n - 2, n - 1].filter((i) => i >= 0 && i < n));
	const keep = new Set(edges);
	let oddKept = 0;
	for (const i of oddItems) {
		if (edges.has(i)) continue;
		if (oddKept >= MAX_ODD) break;
		keep.add(i);
		oddKept++;
	}
	return [...keep].sort((a, b) => a - b);
}

/** Min, max and mean (rounded to 3 places) of each numeric key. */
function numericStatistics(numeric) {
	const stats = Object.create(null);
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
		stats[key] = { min, max, mean: round3(sum / nums.length) };
	}
	return stats;
}

/** Most frequent first; equal counts sort by string, ascending. */
function byCountThenValue(a, b) {
	return b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
}

/** The five most frequent values of each string key that has between 1 and 20 distinct values. */
function topValues(items, keys) {
	const top = Object.create(null);
	for (const key of keys) {
		const counts = new Map();
		for (const [, item] of items) {
			const v = ownValue(item, key);
			if (typeof v === "string") counts.set(v, (counts.get(v) ?? 0) + 1);
		}
		if (counts.size === 0 || counts.size > 20) continue;
		top[key] = [...counts].sort(byCountThenValue).slice(0, 5);
	}
	return top;
}

/** One kept item: its index, with its walked fields (or its walked value when it is not an object). */
function keptEntry(arr, i) {
	const item = arr[i];
	const walked = walk(item);
	return isPlainObject(item) ? { __index: i, ...walked } : { __index: i, __value: walked };
}

function compressRecords(arr) {
	const n = arr.length;
	const items = arr.map((item, i) => [i, item]).filter(([, item]) => isPlainObject(item));
	const { typeSets, nonNull, numeric } = collectKeyStats(items);
	const indices = keptIndices(n, oddItemsByPriority(items, nonNull, numericBounds(numeric, n)));
	return {
		__compressed_array: true,
		__schema: buildSchema(typeSets),
		__stats: { count: n, numeric: numericStatistics(numeric), top: topValues(items, typeSets.keys()) },
		__kept: indices.map((i) => keptEntry(arr, i)),
		__omitted: n - indices.length,
	};
}

function walk(value) {
	if (Array.isArray(value)) {
		const n = value.length;
		if (n > 10 && value.filter(isPlainObject).length / n >= 0.8) {
			return compressRecords(value);
		}
		if (n > 30) {
			return [...value.slice(0, 10).map(walk), `… ${n - 15} more items …`, ...value.slice(-5).map(walk)];
		}
		return value.map(walk);
	}
	if (isPlainObject(value)) {
		return Object.fromEntries(Object.keys(value).map((k) => [k, walk(value[k])]));
	}
	if (typeof value === "string" && value.length > 500) {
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
