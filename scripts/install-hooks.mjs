#!/usr/bin/env node
// `prepare` hook: installs the git hooks for contributors. `pi install` clones this repository
// and runs a production install without dev dependencies, so lefthook is absent there; skip quietly
// instead of failing the install.

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

const bin = join("node_modules", ".bin", process.platform === "win32" ? "lefthook.cmd" : "lefthook");
if (existsSync(bin) && existsSync(".git")) execFileSync(bin, ["install"], { stdio: "inherit" });
