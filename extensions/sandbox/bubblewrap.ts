import { dirname, sep } from "node:path";
import type { SandboxPolicy } from "./policy.ts";

export type PathKind = "folder" | "file" | "missing";

export interface BubblewrapPlan {
	args: string[];
	/** Folders Bubblewrap creates on the host as mount points, to remove once the command is done. */
	leftovers: string[];
}

/** Bubblewrap arguments that give a command the reach `policy` describes. The command goes after them. */
export function planBubblewrap(policy: SandboxPolicy, kindOf: (path: string) => PathKind): BubblewrapPlan {
	const args = ["--ro-bind", "/", "/", "--dev", "/dev", "--unshare-pid", "--proc", "/proc", "--die-with-parent"];
	const leftovers: string[] = [];
	if (!policy.network) args.push("--unshare-net");

	for (const path of policy.write) args.push("--bind-try", path, path);

	for (const path of policy.denyRead) {
		const kind = kindOf(path);
		if (kind === "file") args.push("--ro-bind", "/dev/null", path);
		if (kind === "folder") {
			const holdsReopened = policy.reopen.some((reopened) => reopened.path.startsWith(path + sep));
			args.push("--perms", holdsReopened ? "0111" : "0000", "--tmpfs", path);
		}
	}
	for (const { path, writable } of policy.reopen) args.push(writable ? "--bind-try" : "--ro-bind-try", path, path);

	for (const path of policy.readOnly) {
		if (kindOf(path) !== "missing") {
			args.push("--ro-bind", path, path);
		} else if (kindOf(dirname(path)) === "folder") {
			// An empty read-only folder in its place, so the command cannot create the path either.
			args.push("--tmpfs", path, "--remount-ro", path);
			leftovers.push(path);
		}
	}

	return { args, leftovers };
}
