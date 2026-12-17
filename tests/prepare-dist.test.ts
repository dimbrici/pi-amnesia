import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DefaultResourceLoader } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { buildDistPackageJson, prepareDist } from "../scripts/prepare-dist.mjs";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("buildDistPackageJson", () => {
	it("rewrites pi.extensions to ./dist/index.ts and strips dev metadata when stripDev is true", () => {
		const raw = {
			name: "pi-amnesia",
			version: "0.2.0",
			pi: { extensions: ["./src/index.ts"], changelogPath: "./CHANGELOG.md" },
			scripts: { prepare: "node scripts/install-hooks.mjs", test: "vitest run" },
			peerDependencies: { "@earendil-works/pi-ai": "*" },
			devDependencies: { esbuild: "^0.28.2" },
		};

		const parsed = JSON.parse(buildDistPackageJson(raw, { stripDev: true }));
		expect(parsed.pi).toEqual({ extensions: ["./dist/index.ts"], changelogPath: "./CHANGELOG.md" });
		expect(parsed.peerDependencies).toEqual({ "@earendil-works/pi-ai": "*" });
		expect(parsed.scripts).toBeUndefined();
		expect(parsed.devDependencies).toBeUndefined();
	});

	it("preserves scripts and devDependencies when stripDev is false", () => {
		const raw = {
			name: "pi-amnesia",
			version: "0.2.0",
			pi: { extensions: ["./src/index.ts"] },
			scripts: { build: "node scripts/build.js" },
			devDependencies: { esbuild: "^0.28.2" },
		};

		const parsed = JSON.parse(buildDistPackageJson(raw, { stripDev: false }));
		expect(parsed.pi.extensions).toEqual(["./dist/index.ts"]);
		expect(parsed.scripts).toEqual({ build: "node scripts/build.js" });
		expect(parsed.devDependencies).toEqual({ esbuild: "^0.28.2" });
	});
});

describe("prepareDist", () => {
	it("rejects missing or conflicting mode options", async () => {
		await expect(prepareDist({})).rejects.toThrow(/exactly one/i);
		await expect(prepareDist({ outDir: "/tmp/unused", inPlace: true })).rejects.toThrow(/exactly one/i);
	});

	it("builds a standalone prebuilt package into --out that Pi loads cleanly", async () => {
		const outDir = makeTempDir("pi-amnesia-dist-out-");
		const result = await prepareDist({ outDir });

		expect(result.distFile).toBe(join(outDir, "dist/index.ts"));
		expect(existsSync(result.distFile)).toBe(true);
		expect(existsSync(join(outDir, "README.md"))).toBe(true);
		expect(existsSync(join(outDir, "LICENSE"))).toBe(true);

		const pkg = JSON.parse(readFileSync(join(outDir, "package.json"), "utf8"));
		expect(pkg.pi.extensions).toEqual(["./dist/index.ts"]);
		expect(pkg.scripts).toBeUndefined();
		expect(pkg.devDependencies).toBeUndefined();

		const agentDir = makeTempDir("pi-amnesia-agent-");
		const loader = new DefaultResourceLoader({
			cwd: outDir,
			agentDir,
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			additionalExtensionPaths: [result.distFile],
		});
		await loader.reload();
		const loaded = loader.getExtensions();
		expect(loaded.errors).toEqual([]);
		expect(loaded.extensions).toHaveLength(1);
		expect(loaded.extensions[0]?.tools.has("recall")).toBe(true);
	});

	it("loads src/index.ts cleanly via Pi DefaultResourceLoader (main branch entry)", async () => {
		const agentDir = makeTempDir("pi-amnesia-src-agent-");
		const loader = new DefaultResourceLoader({
			cwd: process.cwd(),
			agentDir,
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			additionalExtensionPaths: [join(process.cwd(), "src/index.ts")],
		});
		await loader.reload();
		const loaded = loader.getExtensions();
		expect(loaded.errors).toEqual([]);
		expect(loaded.extensions).toHaveLength(1);
		expect(loaded.extensions[0]?.tools.has("recall")).toBe(true);
	});

	it("builds dist/index.ts and updates package.json in place for --in-place mode", async () => {
		const fixtureDir = makeTempDir("pi-amnesia-inplace-");
		mkdirSync(join(fixtureDir, "src"), { recursive: true });
		writeFileSync(join(fixtureDir, "src/index.ts"), "export default function ext() { return 42; }\n", "utf8");
		writeFileSync(
			join(fixtureDir, "package.json"),
			`${JSON.stringify(
				{
					name: "pi-amnesia",
					version: "0.2.0",
					type: "module",
					pi: { extensions: ["./src/index.ts"] },
					scripts: { test: "vitest run" },
				},
				null,
				"\t",
			)}\n`,
			"utf8",
		);

		const result = await prepareDist({ cwd: fixtureDir, inPlace: true });
		expect(existsSync(result.distFile)).toBe(true);

		const pkg = JSON.parse(readFileSync(join(fixtureDir, "package.json"), "utf8"));
		expect(pkg.pi.extensions).toEqual(["./dist/index.ts"]);
		expect(pkg.scripts).toEqual({ test: "vitest run" });
		expect(pkg.version).toBe("0.2.0");
	});
});
