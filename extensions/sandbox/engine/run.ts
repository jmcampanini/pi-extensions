import { spawn } from "node:child_process";
import { constants } from "node:os";
import type { BashOperations } from "@earendil-works/pi-coding-agent";
import type { Launch } from "./engine.ts";

const MAX_TIMEOUT_MS = 2_147_483_647;
/** How long the output may stay quiet after the program exits before a leftover background writer is given up on. */
const QUIET_AFTER_EXIT_MS = 100;

const running = new Set<number>();
const killRunning = (): void => running.forEach(killGroup);

/**
 * Starts a launch and reports its output and exit the way Pi's bash tool expects from its `exec` operation:
 * a timeout rejects with `timeout:<seconds>`, a cancelled call rejects with `aborted`, and a program killed
 * by a signal exits with 128 plus the signal number.
 */
export async function run(
	launch: Launch,
	cwd: string,
	options: Parameters<BashOperations["exec"]>[2],
): Promise<{ exitCode: number }> {
	const { onData, signal, timeout, env } = options;
	if (timeout !== undefined && !(Number.isFinite(timeout) && timeout > 0)) {
		throw new Error("Invalid timeout: must be a finite number of seconds");
	}
	if (timeout !== undefined && timeout * 1000 > MAX_TIMEOUT_MS) {
		throw new Error(`Invalid timeout: maximum is ${MAX_TIMEOUT_MS / 1000} seconds`);
	}
	if (signal?.aborted) throw new Error("aborted");

	return await new Promise((resolve, reject) => {
		const child = spawn(launch.file, launch.args, {
			cwd,
			detached: true,
			...(env === undefined ? {} : { env }),
			stdio: ["ignore", "pipe", "pipe", ...launch.inputs.map(() => "pipe" as const)],
		});
		launch.inputs.forEach((input, index) => {
			const pipe = child.stdio[3 + index];
			if (pipe && "end" in pipe) pipe.on("error", () => {}).end(input);
		});
		const pid = child.pid;
		if (pid !== undefined) {
			if (running.size === 0) process.once("exit", killRunning);
			running.add(pid);
		}

		let timedOut = false;
		let exit: { exitCode: number } | undefined;
		let quiet: NodeJS.Timeout | undefined;
		const stop = (): void => {
			if (pid !== undefined) killGroup(pid);
		};
		// A program that already ended keeps its result: the deadline then only cuts off what it left writing.
		const deadline =
			timeout === undefined
				? undefined
				: setTimeout(() => {
						timedOut = exit === undefined;
						stop();
					}, timeout * 1000);

		const finish = (error?: Error): void => {
			clearTimeout(deadline);
			clearTimeout(quiet);
			signal?.removeEventListener("abort", stop);
			if (pid !== undefined && running.delete(pid) && running.size === 0) process.removeListener("exit", killRunning);
			child.removeAllListeners();
			child.stdout?.destroy();
			child.stderr?.destroy();

			if (error) reject(error);
			else if (signal?.aborted) reject(new Error("aborted"));
			else if (timedOut) reject(new Error(`timeout:${timeout}`));
			else resolve(exit ?? { exitCode: 1 });
		};
		const waitForQuiet = (): void => {
			clearTimeout(quiet);
			quiet = setTimeout(finish, QUIET_AFTER_EXIT_MS);
		};
		const forward = (data: Buffer): void => {
			onData(data);
			if (exit !== undefined) waitForQuiet();
		};

		child.stdout?.on("data", forward);
		child.stderr?.on("data", forward);
		signal?.addEventListener("abort", stop, { once: true });
		child.once("error", finish);
		child.once("exit", (code, killedBy) => {
			exit = { exitCode: code ?? (killedBy === null ? 1 : 128 + constants.signals[killedBy]) };
			waitForQuiet();
		});
		child.once("close", () => finish());
	});
}

function killGroup(pid: number): void {
	if (process.platform === "darwin") {
		// macOS signals a group one member at a time, so a shell could start its next command when the
		// current one dies. Stopping the group first narrows that gap, as Pi's own bash tool does.
		try {
			process.kill(-pid, "SIGSTOP");
		} catch {
			// The kill below still runs.
		}
	}
	try {
		process.kill(-pid, "SIGKILL");
	} catch {
		try {
			process.kill(pid, "SIGKILL");
		} catch {
			// Already gone.
		}
	}
}
