import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { CONFIG_DIR_NAME } from "@earendil-works/pi-coding-agent";
import type { SpecificAccess } from "./access.ts";
import type { SandboxSettings } from "./settings.ts";

/** A path that stays read-only. `kind` says what to put in its place when it does not exist, so it cannot be created. */
export interface ProtectedPath {
	path: string;
	kind: "file" | "folder";
}

/** What one sandboxed command may reach, as absolute paths with symlinks resolved. */
export interface SandboxPolicy {
	network: boolean;
	/** Writable paths. Everything else is read-only. */
	write: string[];
	/** Paths the command cannot read. */
	denyRead: string[];
	/** Paths inside a `denyRead` entry that this command was granted. */
	reopen: { path: string; writable: boolean }[];
	/** Paths that stay read-only inside a writable one. No grant short of leaving the sandbox opens them. */
	readOnly: ProtectedPath[];
}

export function resolvePolicy(
	settings: Pick<SandboxSettings, "network" | "write" | "denyRead">,
	access: "sandbox" | SpecificAccess,
	where: { cwd: string; home: string },
): SandboxPolicy {
	const absolute = (path: string): string => absolutePath(path, where);

	const granted = access === "sandbox" ? { network: false, write: [], read: [] } : access;
	const grants = [
		...granted.write.map((path) => ({ path: absolute(path), writable: true })),
		...granted.read.map((path) => ({ path: absolute(path), writable: false })),
	];
	const git = gitPaths(absolute("."));
	const readOnly: ProtectedPath[] = [{ path: absolute(CONFIG_DIR_NAME), kind: "folder" }, ...git.readOnly];
	const denyRead = settings.denyRead
		.map(absolute)
		.filter((denied) => !grants.some((grant) => isInside(denied, grant.path)));

	return {
		network: settings.network || granted.network,
		write: unique([
			...settings.write.map(absolute),
			...git.write,
			...grants.filter((grant) => grant.writable).map((grant) => grant.path),
		]),
		denyRead,
		reopen: grants
			.filter((grant) => denyRead.some((denied) => isInside(grant.path, denied)))
			.map((grant) => ({
				path: grant.path,
				writable: grant.writable && !readOnly.some((kept) => isInside(grant.path, kept.path)),
			})),
		readOnly,
	};
}

/** Expands a leading `~`, resolves a relative path against `cwd`, and resolves symlinks in the part that exists. */
export function absolutePath(path: string, where: { cwd: string; home: string }): string {
	return canonical(path === "~" || path.startsWith("~/") ? join(where.home, path.slice(1)) : resolve(where.cwd, path));
}

export function isInside(path: string, folder: string): boolean {
	return path === folder || path.startsWith(folder.endsWith(sep) ? folder : folder + sep);
}

/**
 * Git's own folder for the repository `cwd` is in. In a linked worktree that folder is outside the project,
 * so commits need it writable. Hooks and config stay read-only: both can run commands outside the sandbox later.
 */
function gitPaths(cwd: string): { write: string[]; readOnly: ProtectedPath[] } {
	for (let folder = cwd; ; folder = dirname(folder)) {
		const dotGit = join(folder, ".git");
		const stats = lstatSync(dotGit, { throwIfNoEntry: false });
		if (stats?.isDirectory()) return { write: [dotGit], readOnly: protectedIn(dotGit, dotGit) };
		if (stats?.isFile()) {
			const own = linkedWorktreeFolder(dotGit);
			if (own === undefined) return { write: [], readOnly: [] };
			const shared = dirname(dirname(own));
			return { write: [shared], readOnly: protectedIn(shared, own) };
		}
		if (stats !== undefined || dirname(folder) === folder) return { write: [], readOnly: [] };
	}
}

function protectedIn(shared: string, own: string): ProtectedPath[] {
	return [
		{ path: join(shared, "hooks"), kind: "folder" },
		...unique([join(shared, "config"), join(shared, "config.worktree"), join(own, "config.worktree")]).map(
			(path): ProtectedPath => ({ path, kind: "file" }),
		),
	];
}

/**
 * The `<repository>/.git/worktrees/<name>` folder a linked worktree's `.git` file points at. The file sits in
 * the project, where a sandboxed command can rewrite it, so the folder counts only when it names this worktree back.
 */
function linkedWorktreeFolder(dotGit: string): string | undefined {
	const pointer = /^gitdir: (.+)$/m.exec(readFileSync(dotGit, "utf8"))?.[1];
	if (pointer === undefined) return undefined;

	const own = canonical(resolve(dirname(dotGit), pointer));
	if (basename(dirname(own)) !== "worktrees") return undefined;
	try {
		const namedBack = canonical(resolve(own, readFileSync(join(own, "gitdir"), "utf8").trim()));
		return namedBack === canonical(dotGit) ? own : undefined;
	} catch {
		return undefined;
	}
}

/** Resolves symlinks in the part of the path that exists. Both sandboxes match the real path. */
function canonical(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		const parent = dirname(path);
		return parent === path ? path : join(canonical(parent), basename(path));
	}
}

function unique(paths: string[]): string[] {
	return [...new Set(paths)];
}
