#!/usr/bin/env node
// Prepares a prebuilt pi-amnesia package with `dist/index.ts` and `pi.extensions`
// pointed at `./dist/index.ts`.
//
// Modes:
//   --out <dir>  Build a standalone installable tree (used for the `build/dist` branch).
//   --in-place   Build `dist/index.ts` and rewrite `package.json` in place (used before `npm pack`).
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { buildExtension } from "./build.js";

const REQUIRED_ROOT_FILES = ["README.md", "LICENSE"];
const OPTIONAL_ROOT_FILES = ["CHANGELOG.md"];

export function buildDistPackageJson(pkg, { stripDev = false } = {}) {
	const next = {
		...pkg,
		pi: {
			...(pkg.pi ?? {}),
			extensions: ["./dist/index.ts"],
		},
	};
	if (stripDev) {
		delete next.devDependencies;
		delete next.scripts;
	}
	return `${JSON.stringify(next, null, "\t")}\n`;
}

export async function prepareDist({ cwd = process.cwd(), outDir, inPlace = false } = {}) {
	if (Boolean(outDir) === Boolean(inPlace)) {
		throw new Error("Specify exactly one of --out <dir> or --in-place.");
	}

	const rootDir = resolve(cwd);
	const pkg = JSON.parse(readFileSync(join(rootDir, "package.json"), "utf8"));

	if (inPlace) {
		await buildExtension({ cwd: rootDir, outfile: join(rootDir, "dist/index.ts") });
		writeFileSync(join(rootDir, "package.json"), buildDistPackageJson(pkg, { stripDev: false }), "utf8");
		return { dir: rootDir, distFile: join(rootDir, "dist/index.ts") };
	}

	const targetDir = resolve(rootDir, outDir);
	mkdirSync(targetDir, { recursive: true });
	const distFile = join(targetDir, "dist/index.ts");
	await buildExtension({ cwd: rootDir, outfile: distFile });
	writeFileSync(join(targetDir, "package.json"), buildDistPackageJson(pkg, { stripDev: true }), "utf8");

	for (const file of REQUIRED_ROOT_FILES) {
		copyFileSync(join(rootDir, file), join(targetDir, file));
	}
	for (const file of OPTIONAL_ROOT_FILES) {
		const src = join(rootDir, file);
		if (existsSync(src)) copyFileSync(src, join(targetDir, file));
	}
	return { dir: targetDir, distFile };
}

function parseCliArgs(argv) {
	let outDir;
	let inPlace = false;
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === "--in-place") {
			inPlace = true;
		} else if (arg === "--out") {
			outDir = argv[i + 1];
			if (!outDir) throw new Error("--out requires a directory path.");
			i += 1;
		} else {
			throw new Error(`Unknown argument: ${arg}`);
		}
	}
	return { outDir, inPlace };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	const options = parseCliArgs(process.argv.slice(2));
	await prepareDist(options);
}
