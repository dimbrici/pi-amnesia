import { spawn } from "node:child_process";

export interface ClipboardCommand {
	command: string;
	args: string[];
}

export type ClipboardCommandRunner = (command: ClipboardCommand, text: string) => Promise<boolean>;

export function getClipboardCommands(platform: NodeJS.Platform = process.platform): ClipboardCommand[] {
	switch (platform) {
		case "darwin":
			return [{ command: "pbcopy", args: [] }];
		case "win32":
			return [{ command: "clip", args: [] }];
		default:
			return [
				{ command: "wl-copy", args: [] },
				{ command: "xclip", args: ["-selection", "clipboard"] },
				{ command: "xsel", args: ["--clipboard", "--input"] },
				{ command: "termux-clipboard-set", args: [] },
			];
	}
}

export async function copyTextToClipboard(
	text: string,
	runner: ClipboardCommandRunner = runClipboardCommand,
	commands: ClipboardCommand[] = getClipboardCommands(),
): Promise<boolean> {
	for (const command of commands) {
		if (await runner(command, text)) return true;
	}
	return false;
}

export interface ClipboardChildProcess {
	stdin: {
		on(event: "error", listener: () => void): unknown;
		end(data: string, encoding: BufferEncoding): unknown;
	};
	on(event: "error", listener: () => void): unknown;
	on(event: "close", listener: (code: number | null) => void): unknown;
	kill(): unknown;
}

export type ClipboardSpawn = (
	command: string,
	args: readonly string[],
	options: { stdio: ["pipe", "ignore", "ignore"] },
) => ClipboardChildProcess;

export interface RunClipboardOptions {
	spawnFn?: ClipboardSpawn;
	timeoutMs?: number;
}

export function runClipboardCommand(
	command: ClipboardCommand,
	text: string,
	options: RunClipboardOptions = {},
): Promise<boolean> {
	const spawnFn = options.spawnFn ?? spawn;
	const timeoutMs = options.timeoutMs ?? 2_000;
	return new Promise((resolve) => {
		let settled = false;
		let timeout: ReturnType<typeof setTimeout> | undefined;

		const finish = (ok: boolean) => {
			if (settled) return;
			settled = true;
			if (timeout) clearTimeout(timeout);
			resolve(ok);
		};

		const child = spawnFn(command.command, command.args, {
			stdio: ["pipe", "ignore", "ignore"],
		});

		timeout = setTimeout(() => {
			child.kill();
			finish(false);
		}, timeoutMs);

		child.on("error", () => finish(false));
		child.on("close", (code) => finish(code === 0));
		child.stdin.on("error", () => undefined);
		child.stdin.end(text, "utf8");
	});
}
