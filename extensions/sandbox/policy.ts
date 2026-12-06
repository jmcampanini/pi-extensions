import { readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { CONFIG_DIR_NAME } from "@earendil-works/pi-coding-agent";
import type { SpecificAccess } from "./access.ts";
import type { SandboxSettings } from "./settings.ts";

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
	readOnly: string[];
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
		reopen: grants.filter((grant) => denyRead.some((denied) => isInside(grant.path, denied))),
		readOnly: [absolute(CONFIG_DIR_NAME), ...git.readOnly],
	};
}

/** Expands a leading `~`, resolves a relative path against `cwd`, and resolves symlinks in the part that exists. */
export function absolutePath(path: string, where: { cwd: string; home: string }): string {
	return canonical(path === "~" || path.startsWith("~/") ? join(where.home, path.slice(1)) : resolve(where.cwd, path));
}

/**
 * Git's own folder for the repository `cwd` is in. In a linked worktree that folder is outside the project,
 * so commits need it writable. Hooks and config stay read-only: both can run commands outside the sandbox later.
 */
function gitPaths(cwd: string): { write: string[]; readOnly: string[] } {
	for (let folder = cwd; ; folder = dirname(folder)) {
		const gitFolder = gitFolderOf(join(folder, ".git"));
		if (gitFolder !== undefined)
			return { write: [gitFolder], readOnly: [join(gitFolder, "hooks"), join(gitFolder, "config")] };
		if (dirname(folder) === folder) return { write: [], readOnly: [] };
	}
}

function gitFolderOf(dotGit: string): string | undefined {
	const stats = statSync(dotGit, { throwIfNoEntry: false });
	if (stats === undefined) return undefined;
	if (stats.isDirectory()) return dotGit;

	const pointer = /^gitdir: (.+)$/m.exec(readFileSync(dotGit, "utf8"))?.[1];
	if (pointer === undefined) return undefined;
	const worktreeFolder = resolve(dirname(dotGit), pointer);
	const shared = readIfPresent(join(worktreeFolder, "commondir"))?.trim();
	return canonical(shared === undefined ? worktreeFolder : resolve(worktreeFolder, shared));
}

function readIfPresent(path: string): string | undefined {
	return statSync(path, { throwIfNoEntry: false }) === undefined ? undefined : readFileSync(path, "utf8");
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

function isInside(path: string, folder: string): boolean {
	return path === folder || path.startsWith(folder.endsWith(sep) ? folder : folder + sep);
}

function unique(paths: string[]): string[] {
	return [...new Set(paths)];
}
