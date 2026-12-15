#!/usr/bin/env node
// Production Pi installs omit dev dependencies and do not install contributor hooks.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";

if (existsSync("node_modules/.bin/biome") && existsSync(".git")) {
	execFileSync("pre-commit", ["run", "install-hooks", "--hook-stage", "manual", "--all-files"], {
		stdio: "inherit",
	});
}
