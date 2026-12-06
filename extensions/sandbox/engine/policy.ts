import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { CONFIG_DIR_NAME } from "@earendil-works/pi-coding-agent";
import type { SpecificAccess } from "../access.ts";
import type { SandboxSettings } from "../settings.ts";

/** A path that stays read-only inside a writable one. */
export interface ProtectedPath {
	path: string;
	/** What to put in its place when it does not exist, so it cannot be created. "none" leaves a missing path alone. */
	placeholder: "file" | "folder" | "none";
	/** A path inside it that this protection leaves as it was. */
	except?: string;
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
	const readOnly: ProtectedPath[] = [{ path: absolute(CONFIG_DIR_NAME), placeholder: "folder" }, ...git.readOnly];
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
 * so commits need it writable. Hooks and config stay read-only, because both can run commands outside the
 * sandbox later, and so do the records of other worktrees.
 */
function gitPaths(cwd: string): { write: string[]; readOnly: ProtectedPath[] } {
	for (let folder = cwd; ; folder = dirname(folder)) {
		const dotGit = join(folder, ".git");
		const stats = lstatSync(dotGit, { throwIfNoEntry: false });
		if (stats?.isDirectory()) return { write: [dotGit], readOnly: protectedIn(dotGit) };
		if (stats?.isFile()) {
			const own = linkedWorktreeFolder(dotGit);
			if (own === undefined) return { write: [], readOnly: [] };
			const shared = dirname(dirname(own));
			return { write: [shared], readOnly: protectedIn(shared, own) };
		}
		if (stats !== undefined || dirname(folder) === folder) return { write: [], readOnly: [] };
	}
}

function protectedIn(shared: string, own?: string): ProtectedPath[] {
	const inEveryCheckout: ProtectedPath[] = [
		{ path: join(shared, "hooks"), placeholder: "folder" },
		{ path: join(shared, "config"), placeholder: "file" },
		{ path: join(shared, "config.worktree"), placeholder: "file" },
	];
	const worktreeRecords = join(shared, "worktrees");
	if (own === undefined) return [...inEveryCheckout, { path: worktreeRecords, placeholder: "folder" }];

	return [
		...inEveryCheckout,
		{ path: worktreeRecords, placeholder: "folder", except: own },
		{ path: join(own, "config.worktree"), placeholder: "file" },
	];
}

/**
 * The `<repository>/.git/worktrees/<name>` folder a linked worktree's `.git` file points at. That file sits in
 * the project, where a sandboxed command can rewrite it, so the folder counts only when it names this worktree
 * back and sits inside something that is a git folder.
 */
function linkedWorktreeFolder(dotGit: string): string | undefined {
	const pointer = /^gitdir: (.+)$/m.exec(readSmallFile(dotGit) ?? "")?.[1];
	if (pointer === undefined) return undefined;

	const own = canonical(resolve(dirname(dotGit), pointer));
	const shared = dirname(dirname(own));
	if (basename(dirname(own)) !== "worktrees") return undefined;
	if (!lstatSync(join(shared, "HEAD"), { throwIfNoEntry: false })?.isFile()) return undefined;
	if (!lstatSync(join(shared, "objects"), { throwIfNoEntry: false })?.isDirectory()) return undefined;

	const backlink = readSmallFile(join(own, "gitdir"))?.trim();
	return backlink !== undefined && canonical(resolve(own, backlink)) === canonical(dotGit) ? own : undefined;
}

/** Reads a regular file of at most a few kilobytes. Anything else, such as a pipe that would block, reads as undefined. */
function readSmallFile(path: string): string | undefined {
	let descriptor: number;
	try {
		descriptor = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
	} catch {
		return undefined;
	}
	try {
		if (!fstatSync(descriptor).isFile()) return undefined;
		const buffer = Buffer.alloc(4096);
		return buffer.toString("utf8", 0, readSync(descriptor, buffer));
	} finally {
		closeSync(descriptor);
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
