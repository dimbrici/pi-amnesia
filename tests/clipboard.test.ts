import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";

import {
	type ClipboardCommand,
	type ClipboardSpawn,
	copyTextToClipboard,
	getClipboardCommands,
	runClipboardCommand,
} from "../src/clipboard.js";

describe("clipboard helper", () => {
	it("uses pbcopy on macOS", () => {
		expect(getClipboardCommands("darwin")).toEqual([{ command: "pbcopy", args: [] }]);
	});

	it("uses clip on Windows", () => {
		expect(getClipboardCommands("win32")).toEqual([{ command: "clip", args: [] }]);
	});

	it("tries common Linux clipboard commands", () => {
		expect(getClipboardCommands("linux").map((command) => command.command)).toEqual([
			"wl-copy",
			"xclip",
			"xsel",
			"termux-clipboard-set",
		]);
	});

	it("stops after the first successful clipboard command", async () => {
		const commands: ClipboardCommand[] = [
			{ command: "first", args: [] },
			{ command: "second", args: [] },
			{ command: "third", args: [] },
		];
		const runner = vi.fn(async (command: ClipboardCommand) => command.command === "second");

		await expect(copyTextToClipboard("text", runner, commands)).resolves.toBe(true);
		expect(runner.mock.calls.map(([command]) => command.command)).toEqual(["first", "second"]);
	});

	it("returns false when all clipboard commands fail", async () => {
		const commands: ClipboardCommand[] = [
			{ command: "first", args: [] },
			{ command: "second", args: [] },
		];
		const runner = vi.fn(async () => false);

		await expect(copyTextToClipboard("text", runner, commands)).resolves.toBe(false);
		expect(runner).toHaveBeenCalledTimes(2);
	});
});

function createFakeChild() {
	const emitter = new EventEmitter();
	const stdinEmitter = new EventEmitter();
	const end = vi.fn();
	const kill = vi.fn();
	return {
		emitter,
		stdinEmitter,
		end,
		kill,
		process: {
			stdin: {
				on: (event: "error", listener: () => void) => stdinEmitter.on(event, listener),
				end,
			},
			on: (event: "error" | "close", listener: (...args: never[]) => void) => emitter.on(event, listener),
			kill,
		},
	};
}

describe("runClipboardCommand", () => {
	const command: ClipboardCommand = { command: "pbcopy", args: ["-p"] };

	it("writes UTF-8 text to stdin, resolves true on exit code 0, and clears the timeout", async () => {
		vi.useFakeTimers();
		try {
			const fake = createFakeChild();
			const spawnFn = vi.fn<ClipboardSpawn>(() => fake.process);

			const promise = runClipboardCommand(command, "hello", { spawnFn, timeoutMs: 50 });
			fake.stdinEmitter.emit("error", new Error("EPIPE"));
			fake.emitter.emit("close", 0);
			vi.advanceTimersByTime(100);

			await expect(promise).resolves.toBe(true);
			expect(fake.kill).not.toHaveBeenCalled();
			expect(spawnFn).toHaveBeenCalledWith("pbcopy", ["-p"], { stdio: ["pipe", "ignore", "ignore"] });
			expect(fake.end).toHaveBeenCalledWith("hello", "utf8");
		} finally {
			vi.useRealTimers();
		}
	});

	it("resolves false on non-zero exit code", async () => {
		const fake = createFakeChild();
		const spawnFn = vi.fn<ClipboardSpawn>(() => fake.process);

		const promise = runClipboardCommand(command, "hello", { spawnFn });
		fake.emitter.emit("close", 1);

		await expect(promise).resolves.toBe(false);
	});

	it("resolves false on child process error", async () => {
		const fake = createFakeChild();
		const spawnFn = vi.fn<ClipboardSpawn>(() => fake.process);

		const promise = runClipboardCommand(command, "hello", { spawnFn });
		fake.emitter.emit("error", new Error("ENOENT"));

		await expect(promise).resolves.toBe(false);
	});

	it("kills the child and resolves false when the timeout elapses", async () => {
		vi.useFakeTimers();
		try {
			const fake = createFakeChild();
			const spawnFn = vi.fn<ClipboardSpawn>(() => fake.process);

			const promise = runClipboardCommand(command, "hello", { spawnFn, timeoutMs: 50 });
			vi.advanceTimersByTime(50);

			await expect(promise).resolves.toBe(false);
			expect(fake.kill).toHaveBeenCalledTimes(1);
		} finally {
			vi.useRealTimers();
		}
	});
});
