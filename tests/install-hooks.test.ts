import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const SCRIPT = resolve(import.meta.dirname, "../scripts/install-hooks.mjs");

describe("scripts/install-hooks.mjs", () => {
	it("skips pre-commit when CI is set even without pre-commit on PATH", () => {
		const res = spawnSync(process.execPath, [SCRIPT], {
			cwd: resolve(import.meta.dirname, ".."),
			env: { CI: "true", PATH: "" },
			encoding: "utf8",
		});
		expect(res.status).toBe(0);
		expect(res.stderr).toBe("");
	});
});
