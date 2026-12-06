import { dirname } from "node:path";
import { isInside, type ProtectedPath, type SandboxPolicy } from "../policy.ts";

export type PathKind = "folder" | "file" | "missing";

export interface BubblewrapPlan {
	args: string[];
	/** Mount points Bubblewrap creates on the host for protected paths that did not exist, to remove once the command is done. */
	leftovers: { path: string; kind: "file" | "folder" }[];
}

/**
 * Bubblewrap arguments that give a command the reach `policy` describes. The command goes after them.
 * A later mount covers an earlier one, so the order is the precedence.
 */
export function planBubblewrap(policy: SandboxPolicy, kindOf: (path: string) => PathKind): BubblewrapPlan {
	const args = ["--ro-bind", "/", "/", "--dev", "/dev", "--unshare-pid", "--proc", "/proc", "--die-with-parent"];
	const leftovers: BubblewrapPlan["leftovers"] = [];
	if (!policy.network) args.push("--unshare-net");

	const protect = ({ path, placeholder, except }: ProtectedPath, exceptWritable: boolean): void => {
		if (kindOf(path) !== "missing") {
			args.push("--ro-bind", path, path);
			if (except !== undefined) args.push(exceptWritable ? "--bind-try" : "--ro-bind-try", except, except);
		} else if (placeholder !== "none" && kindOf(dirname(path)) === "folder") {
			// Something empty and read-only in its place, so the command cannot create the path either.
			args.push(
				...(placeholder === "folder" ? ["--tmpfs", path, "--remount-ro", path] : ["--ro-bind", "/dev/null", path]),
			);
			leftovers.push({ path, kind: placeholder });
		}
	};

	for (const path of policy.write) args.push("--bind-try", path, path);
	for (const kept of policy.readOnly) protect(kept, true);

	for (const path of policy.denyRead) {
		const kind = kindOf(path);
		if (kind === "file") args.push("--ro-bind", "/dev/null", path);
		if (kind === "folder") {
			const holdsReopened = policy.reopen.some((reopened) => isInside(reopened.path, path));
			args.push("--perms", holdsReopened ? "0111" : "0000", "--tmpfs", path);
		}
	}
	for (const { path, writable } of policy.reopen) args.push(writable ? "--bind-try" : "--ro-bind-try", path, path);

	// A reopened folder brings its host contents back, protected paths included.
	for (const kept of policy.readOnly) {
		const reopened = policy.reopen.find((candidate) => isInside(kept.path, candidate.path));
		if (reopened !== undefined) protect(kept, reopened.writable);
	}

	return { args, leftovers };
}
