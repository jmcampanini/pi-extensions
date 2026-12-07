import { spawnSync } from "node:child_process";
import { accessSync, constants, realpathSync, rmdirSync, statSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { chooseProcMount, type PathKind, planBubblewrap, type ProcMount } from "./linux/bubblewrap.ts";
import { isInside, type SandboxPolicy } from "./policy.ts";
import { unixSocketFilter } from "./linux/seccomp.ts";
import { seatbeltProfile } from "./macos/seatbelt.ts";

const SEATBELT = "/usr/bin/sandbox-exec";

/** A program to start directly, with no shell in between, that runs one command inside the sandbox. */
export interface Launch {
	file: string;
	args: string[];
	/** What the program reads from descriptors 3 and up, in order. */
	inputs: Buffer[];
	/** Removes what the sandbox left on the host. Call it once the program has finished. */
	cleanUp(): void;
}

export interface Engine {
	/** The policy with what this machine's sandbox adds to it by itself. `launch` adds the same. */
	applied(policy: SandboxPolicy): SandboxPolicy;
	/** How to run `command` under `shellPath`, or Pi's default shell, inside a sandbox with the reach `policy` describes. */
	launch(command: string, policy: SandboxPolicy, shellPath?: string): Launch;
	/** On Linux, where the sandbox's /proc comes from. */
	proc?: ProcMount;
}

/**
 * The sandbox this machine has, or why it has none. `writable` are the folders a sandboxed command can write to
 * by default: a launcher found inside one could have been planted by an earlier command, so it is passed over.
 */
export function findEngine(writable: readonly string[]): Engine | { problem: string } {
	if (process.platform === "darwin") {
		if (kindOf(SEATBELT) !== "file")
			return { problem: `${SEATBELT} is missing, and macOS commands are sandboxed with it.` };
		// macOS gives each user a temp folder outside /tmp, and mktemp and most tools use it.
		const temp = realpathSync(tmpdir());
		return {
			applied: (policy) => withWritable(policy, temp),
			launch: (command, policy, shellPath) => ({
				file: SEATBELT,
				args: ["-p", seatbeltProfile(withWritable(policy, temp)), ...inShell(command, shellPath)],
				inputs: [],
				cleanUp: () => {},
			}),
		};
	}
	if (process.platform !== "linux")
		return { problem: `There is no sandbox for ${process.platform}. Only Linux and macOS are supported.` };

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
	// Bubblewrap itself stays read-only in every sandbox, so no write grant lets a command replace it.
	const planWith = (proc: ProcMount) => (policy: SandboxPolicy) =>
		planBubblewrap(
			{ ...policy, readOnly: [...policy.readOnly, { path: bubblewrap, placeholder: "none" }] },
			kindOf,
			proc,
		);

	const empty = { network: false, paths: [], readOnly: [] };
	// The trial runs Bubblewrap itself, by its full path, so nothing found on PATH has a say in what the trial reports.
	const proc = chooseProcMount((proc) => {
		const inSandbox = ["--seccomp", "0", ...planWith(proc)(empty).args, "--", bubblewrap, "--version"];
		const trial = spawnSync(bubblewrap, inSandbox, {
			input: filter,
			encoding: "utf8",
		});
		return trial.status === 0 ? undefined : (trial.error?.message ?? trial.stderr).trim();
	});
	if (typeof proc === "object") {
		return {
			problem: `Bubblewrap could not build a sandbox (${proc.failure}). It needs unprivileged user namespaces, which some systems turn off through AppArmor or the kernel.unprivileged_userns_clone setting.`,
		};
	}
	const plan = planWith(proc);

	return {
		proc,
		applied: (policy) => policy,
		launch: (command, policy, shellPath) => {
			const { args, leftovers } = plan(policy);
			return {
				file: bubblewrap,
				args: ["--seccomp", "3", ...args, "--", ...inShell(command, shellPath)],
				inputs: [filter],
				cleanUp: () => {
					for (const { path, kind } of leftovers) {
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

/** The policy with `path` writable, unless a rule of the policy already says what a command may do there. */
function withWritable(policy: SandboxPolicy, path: string): SandboxPolicy {
	if (policy.paths.some((rule) => isInside(path, rule.path))) return policy;
	return { ...policy, paths: [{ path, mode: "write" }, ...policy.paths] };
}

function inShell(command: string, shellPath: string | undefined): string[] {
	return [shellPath ?? defaultShell(), "-c", command];
}

/**
 * Pi's own choice of shell (`/bin/bash`, else bash on PATH, else sh), made without running anything on the host:
 * a bare name is looked up again inside the sandbox.
 */
function defaultShell(): string {
	if (kindOf("/bin/bash") === "file") return "/bin/bash";
	return findOnPath("bash", []) === undefined ? "sh" : "bash";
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

function kindOf(path: string): PathKind {
	try {
		return statSync(path).isDirectory() ? "folder" : "file";
	} catch {
		return "missing";
	}
}
