#!/usr/bin/env node
// Production Pi installs omit dev dependencies, and CI runners do not need local git hooks.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";

const inCi = Boolean(process.env.CI) && process.env.CI !== "0" && process.env.CI !== "false";

if (!inCi && existsSync("node_modules/.bin/biome") && existsSync(".git")) {
	execFileSync("pre-commit", ["run", "install-hooks", "--hook-stage", "manual", "--all-files"], {
		stdio: "inherit",
	});
}
