import { dirname } from "node:path";
import { isInside, modeAt, type PathRule, type ProtectedPath, type SandboxPolicy, shallowFirst } from "../policy.ts";

export type PathKind = "folder" | "file" | "missing";

export interface BubblewrapPlan {
	args: string[];
	/** Mount points Bubblewrap creates on the host for protected paths that did not exist, to remove once the command is done. */
	leftovers: { path: string; kind: "file" | "folder" }[];
}

/** The sandbox's own /dev and /proc, which the host's must never take the place of. */
const OWN_MOUNTS = [
	{ flag: "--dev", path: "/dev" },
	{ flag: "--proc", path: "/proc" },
];

/**
 * Bubblewrap arguments that give a command the reach `policy` describes. The command goes after them.
 * A later mount covers an earlier one, so every path is mounted after the folders above it.
 */
export function planBubblewrap(policy: SandboxPolicy, kindOf: (path: string) => PathKind): BubblewrapPlan {
	const args = ["--ro-bind", "/", "/", "--dev", "/dev", "--unshare-pid", "--proc", "/proc", "--die-with-parent"];
	const leftovers: BubblewrapPlan["leftovers"] = [];
	if (!policy.network) args.push("--unshare-net");

	const hide = (path: string): void => {
		const kind = kindOf(path);
		if (kind === "file") args.push("--ro-bind", "/dev/null", path);
		if (kind === "folder") {
			const holdsOpened = policy.paths.some(
				(other) => other.mode !== "deny" && other.path !== path && isInside(other.path, path),
			);
			args.push("--perms", holdsOpened ? "0111" : "0000", "--tmpfs", path);
		}
	};

	const mount = ({ path, mode }: PathRule): void => {
		if (mode === "deny") return hide(path);
		if (OWN_MOUNTS.some((own) => own.path === path)) return;

		args.push(mode === "write" ? "--bind-try" : "--ro-bind-try", path, path);
		for (const own of OWN_MOUNTS) if (isInside(own.path, path)) args.push(own.flag, own.path);
	};

	/** Keeps a protected path read-only. A hidden one is left hidden, since binding it would bring its contents back. */
	const protect = ({ path, placeholder, except }: ProtectedPath): void => {
		if (kindOf(path) === "missing") {
			const creatable = kindOf(dirname(path)) === "folder" && modeAt(policy.paths, dirname(path)) === "write";
			if (placeholder !== "none" && creatable) {
				// Something empty and read-only in its place, so the command cannot create the path either.
				args.push(
					...(placeholder === "folder" ? ["--tmpfs", path, "--remount-ro", path] : ["--ro-bind", "/dev/null", path]),
				);
				leftovers.push({ path, kind: placeholder });
			}
			return;
		}
		if (modeAt(policy.paths, path) === "deny") return;

		args.push("--ro-bind", path, path);
		if (except !== undefined) {
			args.push(modeAt(policy.paths, except) === "write" ? "--bind-try" : "--ro-bind-try", except, except);
		}
	};

	const steps = shallowFirst([
		...policy.paths.map((rule) => ({ path: rule.path, apply: () => mount(rule) })),
		...policy.readOnly.map((kept) => ({ path: kept.path, apply: () => protect(kept) })),
	]);
	for (const step of steps) step.apply();

	return { args, leftovers };
}
