#!/usr/bin/env node
// Ledger audit (design doc D-41, step 1): how often is a stored reflection later superseded or
// contradicted in real pi sessions, and did the stale reflection keep reaching the model through
// later compaction summaries?
//
//   node scripts/audit/ledger-audit.mjs --top 12
//   node scripts/audit/ledger-audit.mjs --files a.jsonl b.jsonl --model openrouter/anthropic/claude-haiku-5.5
//   node scripts/audit/ledger-audit.mjs --top 12 --no-judge        (candidate counts only, no model calls)
//
// The judge runs through pi's own model registry and credentials (~/.pi/agent), so no extra key is
// needed. Judge answers are cached in <out>/judge-cache.jsonl; a rerun only asks for what is missing.
// Output goes to <out>/<run-id>/: report.md, pairs.jsonl, stale.jsonl, spot-check.md.

import { createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { appendFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
	addCounts,
	answerText,
	auditSession,
	buildJudgePrompt,
	byFileName,
	cacheLine,
	countEverShown,
	countWithTail,
	createProgress,
	errorMessage,
	findCandidates,
	isSessionFile,
	judgeWithRetry,
	meetsMinSize,
	PROMPT_VERSION,
	parseCacheText,
	parseModelSpec,
	parseSession,
	pickExamples,
	planJudgeTasks,
	planSessions,
	rankSessions,
	renderReport,
	renderSpotCheck,
	requireAuth,
	requireModel,
	runPool,
	sessionName,
	summarise,
} from "./ledger-audit-lib.mjs";

const { values: args } = parseArgs({
	allowPositionals: false,
	options: {
		"sessions-dir": { type: "string", default: join(homedir(), ".pi", "agent", "sessions") },
		files: { type: "string", multiple: true },
		top: { type: "string", default: "12" },
		model: { type: "string", default: "github-copilot/claude-haiku-5.5" },
		k: { type: "string", default: "5" },
		concurrency: { type: "string", default: "6" },
		"max-reflections": { type: "string" },
		out: { type: "string", default: "research_notes/audit" },
		"no-judge": { type: "boolean", default: false },
		help: { type: "boolean", short: "h", default: false },
	},
});

if (args.help) {
	console.log(
		readFileSync(new URL(import.meta.url), "utf8")
			.split("\n")
			.slice(1, 13)
			.join("\n")
			.replace(/^\/\/ ?/gm, ""),
	);
	process.exit(0);
}

const K = Number(args.k);
const CONCURRENCY = Number(args.concurrency);
const MAX_REFLECTIONS = args["max-reflections"] ? Number(args["max-reflections"]) : Number.POSITIVE_INFINITY;
const OUT = resolve(args.out);
const RUN_DIR = join(OUT, new Date().toISOString().replace(/[:.]/g, "-"));
const CACHE_PATH = join(OUT, "judge-cache.jsonl");
const REFLECTION_MARKER = '"customType":"om.reflections.recorded"';
const log = (/** @type {string} */ msg) => process.stderr.write(`${msg}\n`);

const selection = args.files
	? { files: args.files.map((f) => resolve(f)), smallSkipped: 0 }
	: await selectTopSessions(args["sessions-dir"], Number(args.top));
// Oldest first, so a parent session is read before its forks and owns the reflections they share.
const files = [...selection.files].sort(byFileName);
if (files.length === 0) {
	log("No session files with reflections found.");
	process.exit(1);
}
if (!args.files) log(`${selection.smallSkipped} session files under 100 KB skipped`);
mkdirSync(RUN_DIR, { recursive: true });

const parsed = files.map((file) => {
	const ledger = parseSession(readFileSync(file, "utf8"));
	return { name: sessionName(file), ledger, candidates: findCandidates(ledger.items, { k: K }) };
});

const sessions = planSessions(parsed, MAX_REFLECTIONS);
for (const s of sessions) {
	log(
		`${s.name}: ${s.ledger.reflections.length} reflections, ${s.duplicates} fork duplicates, ${s.withCandidates} with candidates, ${s.toJudge.length} to judge, ${s.ledger.compactions.length} compactions`,
	);
}

/** @type {Map<string, { verdict: string | null, reason: string }[]>} */
const judgements = new Map();
if (!args["no-judge"]) await judgeAll();

const allAnalyses = [];
/** @type {any[]} */
const pairs = [];
/** @type {any[]} */
const staleRows = [];
const perSession = sessions.map((s) => {
	const audit = auditSession({
		name: s.name,
		ledger: s.ledger,
		candidates: s.candidates,
		toJudge: s.toJudge,
		skipIds: s.skipIds,
		verdictsFor: (r, cands) => judgements.get(cacheKey(r, cands)),
	});
	allAnalyses.push(...audit.analyses);
	pairs.push(...audit.pairs);
	staleRows.push(...audit.staleRows);
	if (audit.counts.badLines > 0) log(`${s.name}: ${audit.counts.badLines} bad lines skipped`);
	return {
		name: s.name,
		counts: audit.counts,
		totals: summarise({
			...audit.counts,
			everShown: countEverShown(
				s.ledger.reflections.filter((r) => !s.skipIds.has(r.id)),
				s.ledger.compactions,
			),
			analyses: audit.analyses,
		}),
	};
});

const all = summarise({
	...addCounts(...perSession.map((s) => s.counts)),
	everShown: perSession.reduce((n, s) => n + s.totals.everShown, 0),
	analyses: allAnalyses,
});

writeFileSync(
	join(RUN_DIR, "report.md"),
	renderReport(
		perSession.map((s) => ({ name: s.name, totals: s.totals })),
		all,
		{
			model: args["no-judge"] ? "none (--no-judge)" : args.model,
			k: K,
			generatedAt: new Date().toISOString(),
			examples: pickExamples(staleRows),
		},
	),
);
writeFileSync(join(RUN_DIR, "pairs.jsonl"), pairs.map((p) => JSON.stringify(p)).join("\n"));
writeFileSync(join(RUN_DIR, "stale.jsonl"), staleRows.map((p) => JSON.stringify(p)).join("\n"));
writeFileSync(join(RUN_DIR, "spot-check.md"), renderSpotCheck(pairs));
writeFileSync(join(RUN_DIR, "sessions.txt"), files.join("\n"));
log(`\nWrote ${RUN_DIR}/report.md (${pairs.length} judged pairs, ${staleRows.length} stale reflections)`);

// --- judge -------------------------------------------------------------------------------------

async function judgeAll() {
	const plan = planJudgeTasks(sessions, loadCache(), cacheKey);
	plan.cached.forEach((verdicts, key) => {
		judgements.set(key, verdicts);
	});
	log(`Judge: ${judgements.size} cached, ${plan.tasks.length} to ask ${args.model}`);
	if (plan.tasks.length === 0) return;

	const { registry, model } = await openModel(args.model);
	const progress = createProgress(plan.tasks.length, log);
	await runPool(plan.tasks, async (task) => progress.record(await judgeOne(task, registry, model)), CONCURRENCY);
	const { done, failed } = progress.totals();
	log(`Judge finished: ${done} asked, ${failed} failed`);
}

/**
 * Ask the judge about one reflection and keep the answer in memory and in the cache file.
 * @param {{ key: string, r: any, cands: any[] }} task
 * @param {any} registry @param {any} model
 * @returns {Promise<boolean>} whether an answer was kept
 */
async function judgeOne(task, registry, model) {
	const prompt = buildJudgePrompt(
		task.r,
		task.cands.map((c) => c.item),
	);
	try {
		const verdicts = await judgeWithRetry((p) => completeOnce(registry, model, p), prompt, task.cands.length);
		judgements.set(task.key, verdicts);
		await appendFile(CACHE_PATH, cacheLine(task.key, verdicts));
		return true;
	} catch (err) {
		log(`  judge failed for ${task.r.id}: ${errorMessage(err)}`);
		return false;
	}
}

/**
 * No `reasoning` option, so the model does not think first; thinking would use up `maxTokens` and
 * leave no text.
 * @param {any} registry @param {any} model @param {string} prompt
 */
async function completeOnce(registry, model, prompt) {
	const res = await registry
		.streamSimple(model, { messages: [{ role: "user", content: prompt, timestamp: Date.now() }] }, { maxTokens: 1000 })
		.result();
	return answerText(res);
}

/** @param {string} spec provider/model-id; the model id may itself contain slashes. */
async function openModel(spec) {
	const { provider, id } = parseModelSpec(spec);
	const { ModelRuntime, ModelRegistry, getAgentDir } = await import("@earendil-works/pi-coding-agent");
	const dir = getAgentDir();
	const runtime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: join(dir, "models.json") });
	const registry = new ModelRegistry(runtime);
	const model = requireModel(registry.find(provider, id), spec);
	requireAuth(await registry.getApiKeyAndHeaders(model), spec);
	return { registry, model };
}

/** @returns {Map<string, { verdict: string | null, reason: string }[]>} */
function loadCache() {
	if (!existsSync(CACHE_PATH)) return new Map();
	return parseCacheText(readFileSync(CACHE_PATH, "utf8"), PROMPT_VERSION);
}

/** @param {{ id: string }} r @param {{ item: { id: string } }[]} cands */
function cacheKey(r, cands) {
	return `${args.model}|${r.id}|${cands.map((c) => c.item.id).join(",")}`;
}

// --- selection ---------------------------------------------------------------------------------

/** The `top` session files of at least 100 KB with the most reflection ledger entries. */
async function selectTopSessions(dir, top) {
	const files = existsSync(dir) ? listSessionFiles(dir) : [];
	const sized = files.map((file) => ({ file, size: statSync(file).size }));
	const large = sized.filter((s) => meetsMinSize(s.size)).map((s) => s.file);
	// One file at a time: running many streams at once can exhaust the file handles.
	const counted = await runPool(
		large,
		async (file) => ({ file, n: await countOccurrences(file, REFLECTION_MARKER) }),
		1,
	);
	return { files: rankSessions(counted, top), smallSkipped: sized.length - large.length };
}

/** Every `.jsonl` file under `dir`, recursively. */
function listSessionFiles(dir) {
	return readdirSync(dir, { withFileTypes: true })
		.flatMap((e) => (e.isDirectory() ? listSessionFiles(join(dir, e.name)) : [join(dir, e.name)]))
		.filter(isSessionFile);
}

/** @param {string} file @param {string} needle */
function countOccurrences(file, needle) {
	return new Promise((res, rej) => {
		let n = 0;
		let tail = "";
		createReadStream(file, { encoding: "utf8" })
			.on("data", (chunk) => {
				const step = countWithTail(chunk, tail, needle);
				n += step.n;
				tail = step.tail;
			})
			.on("end", () => res(n))
			.on("error", rej);
	});
}
