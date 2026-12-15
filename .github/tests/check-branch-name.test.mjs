import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const guard = fileURLToPath(new URL("../scripts/check-branch-name.sh", import.meta.url));

// The environment without the variable pre-commit sets at the pre-push stage, so a
// developer pushing while the suite runs cannot change the outcome.
function cleanEnv(extra = {}) {
	const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", ...extra };
	if (!("PRE_COMMIT_REMOTE_BRANCH" in extra)) delete env.PRE_COMMIT_REMOTE_BRANCH;
	return env;
}

function check(name) {
	return spawnSync(guard, [name], { encoding: "utf8", env: cleanEnv() });
}

function git(dir, ...args) {
	const result = spawnSync("git", args, { cwd: dir, encoding: "utf8", env: cleanEnv() });
	assert.equal(result.status, 0, result.stderr);
	return result;
}

// A repository with one commit, checked out on the given branch.
function withRepoOn(branch, fn) {
	const dir = mkdtempSync(join(tmpdir(), "branch-name-"));
	try {
		git(dir, "init", "-q", "-b", "main");
		git(dir, "config", "user.name", "Test Human");
		git(dir, "config", "user.email", "test@example.com");
		git(dir, "config", "commit.gpgsign", "false");
		writeFileSync(join(dir, "file.txt"), "x\n");
		git(dir, "add", "file.txt");
		git(dir, "commit", "-q", "-m", "chore: seed");
		if (branch === null) git(dir, "checkout", "-q", "--detach");
		else if (branch !== "main") git(dir, "checkout", "-q", "-b", branch);
		return fn(dir);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

function runIn(dir, extraEnv = {}) {
	return spawnSync(guard, [], { cwd: dir, encoding: "utf8", env: cleanEnv(extraEnv) });
}

const types = ["build", "chore", "ci", "docs", "feat", "fix", "perf", "refactor", "revert", "style", "test"];

test("accepts every Conventional Commit type as a prefix", () => {
	for (const type of types) {
		const result = check(`${type}/enforce-branch-names`);
		assert.equal(result.status, 0, `${type}: ${result.stderr}`);
	}
});

test("accepts a nested name and a full ref", () => {
	assert.equal(check("feat/skills/slice-4").status, 0);
	assert.equal(check("refs/heads/fix/relay-review-bugs").status, 0);
});

test("accepts main and the branches the release and dependency bots create", () => {
	assert.equal(check("main").status, 0);
	assert.equal(check("release-please--branches--main--components--bm").status, 0);
	assert.equal(check("dependabot/npm_and_yarn/esbuild-0.28.3").status, 0);
	assert.equal(check("dependabot/github_actions/actions/checkout-7.0.2").status, 0);
});

test("rejects an agent-named branch and says which prefixes are allowed", () => {
	const result = check("claude/project-thread-uhih0t");
	assert.equal(result.status, 1);
	assert.match(result.stderr, /claude\/project-thread-uhih0t/);
	assert.match(result.stderr, /feat\//);
	assert.match(result.stderr, /git branch -m/);
});

test("rejects names without a type prefix, unknown types and malformed slugs", () => {
	for (const name of [
		"dispatch-provider-probe",
		"feature/thing",
		"feat",
		"feat/",
		"Feat/thing",
		"feat/Thing",
		"feat/-thing",
		"feat/thing//double",
		"feat/thing/",
		"feat/has space",
	]) {
		assert.equal(check(name).status, 1, `expected rejection of ${JSON.stringify(name)}`);
	}
});

test("checks the current branch when given no argument", () => {
	withRepoOn("feat/good-name", (dir) => assert.equal(runIn(dir).status, 0));
	withRepoOn("claude/bad-name", (dir) => assert.equal(runIn(dir).status, 1));
});

test("passes on a detached HEAD, where there is no branch to name", () => {
	withRepoOn(null, (dir) => assert.equal(runIn(dir).status, 0));
});

test("at the pre-push stage, checks the remote branch rather than the local one", () => {
	withRepoOn("feat/good-name", (dir) => {
		const bad = runIn(dir, { PRE_COMMIT_REMOTE_BRANCH: "refs/heads/claude/sneaky" });
		assert.equal(bad.status, 1);
		assert.match(bad.stderr, /claude\/sneaky/);
	});
	withRepoOn("claude/bad-name", (dir) => {
		const good = runIn(dir, { PRE_COMMIT_REMOTE_BRANCH: "refs/heads/fix/renamed" });
		assert.equal(good.status, 0, good.stderr);
	});
});

test("rejects more than one argument", () => {
	const result = spawnSync(guard, ["feat/a", "feat/b"], { encoding: "utf8", env: cleanEnv() });
	assert.equal(result.status, 2);
});

// The ruleset is applied to GitHub by hand (docs/contributing-checks.md), so the file
// in the repository is the record. It must allow exactly what the script allows.
test("the repository ruleset allows the same prefixes as the script", () => {
	const rulesetPath = fileURLToPath(new URL("../../.github/rulesets/branch-names.json", import.meta.url));
	const ruleset = JSON.parse(readFileSync(rulesetPath, "utf8"));
	const scriptTypes = readFileSync(guard, "utf8")
		.match(/^types='([^']+)'$/m)[1]
		.split("|");
	assert.deepEqual(scriptTypes, types);
	assert.deepEqual(ruleset.conditions.ref_name.include, ["~ALL"]);
	assert.deepEqual(ruleset.conditions.ref_name.exclude, [
		"~DEFAULT_BRANCH",
		...types.map((type) => `refs/heads/${type}/**`),
		"refs/heads/dependabot/**",
		"refs/heads/release-please--**",
	]);
	assert.deepEqual(ruleset.rules, [{ type: "creation" }]);
	assert.deepEqual(ruleset.bypass_actors, []);
});
