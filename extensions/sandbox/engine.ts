import { spawnSync } from "node:child_process";
import {
	accessSync,
	constants,
	mkdirSync,
	readFileSync,
	realpathSync,
	rmdirSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import { getAgentDir, getShellConfig } from "@earendil-works/pi-coding-agent";
import { type PathKind, planBubblewrap } from "./bubblewrap.ts";
import { isInside, type SandboxPolicy } from "./policy.ts";
import { unixSocketFilter } from "./seccomp.ts";
import { seatbeltProfile } from "./seatbelt.ts";

const SEATBELT = "/usr/bin/sandbox-exec";
const FILTER_FD = "9";

export interface SandboxedCommand {
	/** A shell command that runs the original command inside the sandbox. */
	command: string;
	/** Removes what the sandbox left on the host. Call it once the command has finished. */
	cleanUp(): void;
}

export interface Engine {
	/** Wraps `command` so that `shellPath`, or Pi's default shell, runs it inside a sandbox with the reach `policy` describes. */
	wrap(command: string, policy: SandboxPolicy, shellPath?: string): SandboxedCommand;
}

/**
 * The sandbox this machine has, or why it has none. `writable` are the folders a sandboxed command can write to
 * by default: a launcher found inside one could have been planted by an earlier command, so it is passed over.
 */
export function findEngine(
	writable: readonly string[],
	platform: NodeJS.Platform = process.platform,
): Engine | { problem: string } {
	if (platform === "darwin") {
		if (kindOf(SEATBELT) !== "file")
			return { problem: `${SEATBELT} is missing, and macOS commands are sandboxed with it.` };
		return {
			wrap: (command, policy, shellPath) => ({
				command: shellWords(["exec", SEATBELT, "-p", seatbeltProfile(policy), ...inShell(command, shellPath)]),
				cleanUp: () => {},
			}),
		};
	}
	if (platform !== "linux")
		return { problem: `There is no sandbox for ${platform}. Only Linux and macOS are supported.` };

	const filter = unixSocketFilter(process.arch);
	if (filter === undefined)
		return {
			problem: `There is no Unix socket filter for ${process.arch}. Only x64 and arm64 are supported on Linux.`,
		};
	const bubblewrap = findOnPath("bwrap", writable);
	if (bubblewrap === undefined) {
		return {
			problem:
				"Bubblewrap was not found. Install the bubblewrap package so that bwrap is on PATH, outside the project and /tmp.",
		};
	}
	const filterFile = join(getAgentDir(), "sandbox", `no-unix-sockets-${process.arch}.bpf`);
	const sandboxed = (policy: SandboxPolicy) => {
		keepFile(filterFile, filter);
		const plan = planBubblewrap(policy, kindOf, [bubblewrap, filterFile]);
		return { ...plan, args: ["--seccomp", FILTER_FD, ...plan.args] };
	};

	const trial = spawnSync(
		"sh",
		[
			"-c",
			`${shellWords([bubblewrap, ...sandboxed({ network: false, write: [], denyRead: [], reopen: [], readOnly: [] }).args, "true"])} ${FILTER_FD}<${shellWords([filterFile])}`,
		],
		{ encoding: "utf8" },
	);
	if (trial.status !== 0) {
		return {
			problem: `Bubblewrap could not build a sandbox (${(trial.error?.message ?? trial.stderr).trim()}). It needs unprivileged user namespaces, which some systems turn off through AppArmor or the kernel.unprivileged_userns_clone setting.`,
		};
	}

	return {
		wrap: (command, policy, shellPath) => {
			const plan = sandboxed(policy);
			return {
				command: `${shellWords(["exec", bubblewrap, ...plan.args, "--", ...inShell(command, shellPath)])} ${FILTER_FD}<${shellWords([filterFile])}`,
				cleanUp: () => {
					for (const { path, kind } of plan.leftovers) {
						try {
							if (kind === "folder") rmdirSync(path);
							else if (statSync(path).size === 0) unlinkSync(path);
						} catch {
							// Something else changed the path since, so it is no longer ours to remove.
						}
					}
				},
			};
		},
	};
}

function inShell(command: string, shellPath: string | undefined): string[] {
	const { shell, args } = getShellConfig(shellPath);
	return [shell, ...args, command];
}

function findOnPath(name: string, writable: readonly string[]): string | undefined {
	for (const folder of (process.env.PATH ?? "").split(delimiter)) {
		if (!isAbsolute(folder)) continue;
		try {
			const found = realpathSync(join(folder, name));
			if (writable.some((root) => isInside(found, root))) continue;
			accessSync(found, constants.X_OK);
			return found;
		} catch {
			// Not in this folder.
		}
	}
	return undefined;
}

function keepFile(path: string, content: Buffer): void {
	try {
		if (readFileSync(path).equals(content)) return;
	} catch {
		// Missing, so it is written below.
	}
	mkdirSync(join(path, ".."), { recursive: true });
	writeFileSync(path, content);
}

function kindOf(path: string): PathKind {
	try {
		return statSync(path).isDirectory() ? "folder" : "file";
	} catch {
		return "missing";
	}
}

function shellWords(words: readonly string[]): string {
	return words.map((word) => `'${word.replaceAll("'", "'\\''")}'`).join(" ");
}
