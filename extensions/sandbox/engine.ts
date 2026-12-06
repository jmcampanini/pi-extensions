import { spawnSync } from "node:child_process";
import { rmdirSync, statSync } from "node:fs";
import { type PathKind, planBubblewrap } from "./bubblewrap.ts";
import type { SandboxPolicy } from "./policy.ts";
import { seatbeltProfile } from "./seatbelt.ts";

const SEATBELT = "/usr/bin/sandbox-exec";

export interface SandboxedCommand {
	/** A shell command that runs the original command inside the sandbox. */
	command: string;
	/** Removes what the sandbox left on the host. Call it once the command has finished. */
	cleanUp(): void;
}

export function sandboxCommand(
	command: string,
	policy: SandboxPolicy,
	platform: NodeJS.Platform = process.platform,
): SandboxedCommand {
	if (platform === "darwin") {
		return {
			command: shellWords(["exec", SEATBELT, "-p", seatbeltProfile(policy), "bash", "-c", command]),
			cleanUp: () => {},
		};
	}

	const plan = planBubblewrap(policy, kindOf);
	return {
		command: shellWords(["exec", "bwrap", ...plan.args, "--", "bash", "-c", command]),
		cleanUp: () => {
			for (const folder of plan.leftovers) {
				try {
					rmdirSync(folder);
				} catch {
					// Something filled the folder, so it is no longer ours to remove.
				}
			}
		},
	};
}

let problem: { found: string | undefined } | undefined;

/** Why this machine cannot sandbox a command, or undefined when it can. Checked once per process. */
export function sandboxProblem(): string | undefined {
	problem ??= { found: findSandboxProblem(process.platform) };
	return problem.found;
}

function findSandboxProblem(platform: NodeJS.Platform): string | undefined {
	if (platform === "darwin") {
		return kindOf(SEATBELT) === "file"
			? undefined
			: `${SEATBELT} is missing, and macOS commands are sandboxed with it.`;
	}
	if (platform !== "linux") return `There is no sandbox for ${platform}. Only Linux and macOS are supported.`;

	const trial = spawnSync(
		"bwrap",
		[...planBubblewrap({ network: false, write: [], denyRead: [], reopen: [], readOnly: [] }, kindOf).args, "true"],
		{
			encoding: "utf8",
		},
	);
	if (trial.error)
		return `Bubblewrap did not start (${trial.error.message}). Install the bubblewrap package so that bwrap is on PATH.`;
	if (trial.status !== 0) {
		return `Bubblewrap could not build a sandbox (${trial.stderr.trim()}). It needs unprivileged user namespaces, which some systems turn off through AppArmor or the kernel.unprivileged_userns_clone setting.`;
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

function shellWords(words: readonly string[]): string {
	return words.map((word) => `'${word.replaceAll("'", "'\\''")}'`).join(" ");
}
