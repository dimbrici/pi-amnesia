import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const createBranch = fileURLToPath(new URL("../../scripts/new-branch.sh", import.meta.url));
const checkPush = fileURLToPath(new URL("../scripts/check-push-branches.sh", import.meta.url));
const project = fileURLToPath(new URL("../../", import.meta.url));
const lefthook = join(project, "node_modules/.bin/lefthook");
const sha = "1".repeat(40);

function withRepo(fn) {
	const dir = mkdtempSync(join(tmpdir(), "amnesia-branch-"));
	const env = {
		...process.env,
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_NOSYSTEM: "1",
		LEFTHOOK: "1",
		LEFTHOOK_BIN: lefthook,
		npm_config_offline: "true",
	};
	const run = (command, args, input) =>
		spawnSync(command, args, { cwd: dir, env, input, encoding: "utf8", timeout: 10000 });
	try {
		assert.equal(run("git", ["init", "-q", "-b", "main"]).status, 0);
		assert.equal(run("git", ["config", "user.name", "Test Human"]).status, 0);
		assert.equal(run("git", ["config", "user.email", "test@example.com"]).status, 0);
		assert.equal(run("git", ["config", "commit.gpgsign", "false"]).status, 0);
		writeFileSync(join(dir, "file.txt"), "seed\n");
		assert.equal(run("git", ["add", "."]).status, 0);
		assert.equal(run("git", ["commit", "-q", "-m", "chore: seed"]).status, 0);
		fn(run, dir);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

function installHooks(run, dir) {
	copyFileSync(join(project, "lefthook.yml"), join(dir, "lefthook.yml"));
	copyFileSync(join(project, "commitlint.config.mjs"), join(dir, "commitlint.config.mjs"));
	mkdirSync(join(dir, ".github/scripts"), { recursive: true });
	for (const name of ["check-branch-name.sh", "check-push-branches.sh", "check-commit-message.sh"]) {
		copyFileSync(join(project, ".github/scripts", name), join(dir, ".github/scripts", name));
	}
	symlinkSync(join(project, "node_modules"), join(dir, "node_modules"), "dir");
	assert.equal(run(lefthook, ["install"]).status, 0);
}

test("the installed pre-commit blocks invalid branches before other checks", () => {
	withRepo((run, dir) => {
		installHooks(run, dir);
		assert.equal(run("git", ["switch", "-qc", "codex/invalid"]).status, 0);
		writeFileSync(join(dir, "file.txt"), "changed\n");
		assert.equal(run("git", ["add", "file.txt"]).status, 0);
		const result = run("git", ["commit", "-m", "chore: rejected branch"]);
		assert.equal(result.status, 1, result.stdout + result.stderr);
		assert.match(result.stdout + result.stderr, /not an allowed branch name/);
		assert.doesNotMatch(result.stdout + result.stderr, /commit-msg/);
	});
});

test("the installed hooks block invalid branches even on empty commits", () => {
	withRepo((run, dir) => {
		installHooks(run, dir);
		assert.equal(run("git", ["switch", "-qc", "codex/invalid"]).status, 0);
		const before = run("git", ["rev-parse", "HEAD"]).stdout;
		const result = run("git", ["commit", "--allow-empty", "-m", "chore: rejected branch"]);
		assert.equal(result.status, 1, result.stdout + result.stderr);
		assert.match(result.stdout + result.stderr, /not an allowed branch name/);
		assert.equal(run("git", ["rev-parse", "HEAD"]).stdout, before);
		assert.equal(run("git", ["branch", "-m", "feat/hook-check"]).status, 0);
		const accepted = run("git", ["commit", "--allow-empty", "-m", "chore: allowed branch"]);
		assert.equal(accepted.status, 0, accepted.stdout + accepted.stderr);
	});
});

test("the installed pre-push blocks an invalid explicit remote destination", () => {
	withRepo((run, dir) => {
		installHooks(run, dir);
		const remote = join(dir, "remote.git");
		assert.equal(run("git", ["init", "-q", "--bare", remote]).status, 0);
		const result = run("git", ["push", remote, "HEAD:codex/invalid"]);
		assert.equal(result.status, 1, result.stdout + result.stderr);
		assert.match(result.stdout + result.stderr, /not an allowed branch name/);
		assert.equal(run("git", ["ls-remote", remote]).stdout, "");
	});
});

test("branch creation rejects invalid names before creating a ref", () => {
	withRepo((run) => {
		const result = run("sh", [createBranch, "codex/generated-name", "main"]);
		assert.equal(result.status, 1, result.stderr);
		assert.match(result.stderr, /not an allowed branch name/);
		assert.equal(run("git", ["branch", "--show-current"]).stdout.trim(), "main");
		assert.equal(run("git", ["show-ref", "--verify", "refs/heads/codex/generated-name"]).status, 128);
	});
});

test("branch creation accepts the change type and preserves the selected base", () => {
	withRepo((run) => {
		const before = run("git", ["rev-parse", "main"]).stdout;
		const result = run("sh", [createBranch, "feat/session-search", "main"]);
		assert.equal(result.status, 0, result.stderr);
		assert.equal(run("git", ["branch", "--show-current"]).stdout.trim(), "feat/session-search");
		assert.equal(run("git", ["rev-parse", "HEAD"]).stdout, before);
	});
});

test("push validation rejects every invalid destination in a multi-ref push", () => {
	const input = [
		`refs/heads/feat/good ${sha} refs/heads/feat/good ${"0".repeat(40)}`,
		`refs/heads/feat/good ${sha} refs/heads/codex/invalid ${"0".repeat(40)}`,
		"",
	].join("\n");
	const result = spawnSync("sh", [checkPush], { input, encoding: "utf8" });
	assert.equal(result.status, 1, result.stderr);
	assert.match(result.stderr, /codex\/invalid/);
});

test("push validation permits allowed destinations and deleting an old invalid ref", () => {
	const input = [
		`refs/heads/feat/good ${sha} refs/heads/fix/good ${"0".repeat(40)}`,
		`(delete) ${"0".repeat(40)} refs/heads/codex/old ${sha}`,
		`refs/tags/v1 ${sha} refs/tags/v1 ${"0".repeat(40)}`,
		"",
	].join("\n");
	const result = spawnSync("sh", [checkPush], { input, encoding: "utf8" });
	assert.equal(result.status, 0, result.stderr);
});
