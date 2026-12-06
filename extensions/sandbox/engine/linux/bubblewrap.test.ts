import { describe, expect, it } from "vitest";
import { type PathKind, planBubblewrap } from "./bubblewrap.ts";
import type { SandboxPolicy } from "../policy.ts";

const BASE = ["--ro-bind", "/", "/", "--dev", "/dev", "--unshare-pid", "--proc", "/proc", "--die-with-parent"];
const POLICY: SandboxPolicy = { network: false, write: [], denyRead: [], reopen: [], readOnly: [] };

const kinds =
	(known: Record<string, PathKind>) =>
	(path: string): PathKind =>
		known[path] ?? "missing";

describe("planBubblewrap", () => {
	it("mounts everything read-only and cuts the network", () => {
		expect(planBubblewrap(POLICY, kinds({}))).toEqual({ args: [...BASE, "--unshare-net"], leftovers: [] });
	});

	it("leaves the network alone when the policy has it", () => {
		expect(planBubblewrap({ ...POLICY, network: true }, kinds({})).args).toEqual(BASE);
	});

	it("binds each write path, skipping one that does not exist", () => {
		const plan = planBubblewrap({ ...POLICY, network: true, write: ["/repo", "/tmp"] }, kinds({}));

		expect(plan.args).toEqual([...BASE, "--bind-try", "/repo", "/repo", "--bind-try", "/tmp", "/tmp"]);
	});

	it("covers a denied folder with an unreadable empty one and a denied file with an empty one", () => {
		const plan = planBubblewrap(
			{ ...POLICY, network: true, denyRead: ["/home/me/.ssh", "/home/me/.netrc", "/home/me/.aws"] },
			kinds({ "/home/me/.ssh": "folder", "/home/me/.netrc": "file" }),
		);

		expect(plan.args).toEqual([
			...BASE,
			"--perms",
			"0000",
			"--tmpfs",
			"/home/me/.ssh",
			"--ro-bind",
			"/dev/null",
			"/home/me/.netrc",
		]);
	});

	it("puts a reopened path back inside a denied folder that can then be entered and not listed", () => {
		const plan = planBubblewrap(
			{
				...POLICY,
				network: true,
				denyRead: ["/home/me/.ssh", "/home/me/.ssh2"],
				reopen: [
					{ path: "/home/me/.ssh/config", writable: false },
					{ path: "/home/me/.ssh/known_hosts", writable: true },
				],
			},
			kinds({ "/home/me/.ssh": "folder", "/home/me/.ssh2": "folder" }),
		);

		expect(plan.args).toEqual([
			...BASE,
			"--perms",
			"0111",
			"--tmpfs",
			"/home/me/.ssh",
			"--perms",
			"0000",
			"--tmpfs",
			"/home/me/.ssh2",
			"--ro-bind-try",
			"/home/me/.ssh/config",
			"/home/me/.ssh/config",
			"--bind-try",
			"/home/me/.ssh/known_hosts",
			"/home/me/.ssh/known_hosts",
		]);
	});

	it("protects a path after the write paths, and blocks creating one that is missing", () => {
		const plan = planBubblewrap(
			{
				...POLICY,
				network: true,
				write: ["/repo"],
				readOnly: [
					{ path: "/repo/.pi", placeholder: "folder" },
					{ path: "/repo/.git/hooks", placeholder: "folder" },
					{ path: "/repo/.git/config", placeholder: "file" },
					{ path: "/repo/.git/config.worktree", placeholder: "file" },
				],
			},
			kinds({ "/repo": "folder", "/repo/.git": "folder", "/repo/.git/hooks": "folder", "/repo/.git/config": "file" }),
		);

		expect(plan).toEqual({
			args: [
				...BASE,
				"--bind-try",
				"/repo",
				"/repo",
				"--tmpfs",
				"/repo/.pi",
				"--remount-ro",
				"/repo/.pi",
				"--ro-bind",
				"/repo/.git/hooks",
				"/repo/.git/hooks",
				"--ro-bind",
				"/repo/.git/config",
				"/repo/.git/config",
				"--ro-bind",
				"/dev/null",
				"/repo/.git/config.worktree",
			],
			leftovers: [
				{ path: "/repo/.pi", kind: "folder" },
				{ path: "/repo/.git/config.worktree", kind: "file" },
			],
		});
	});

	it("skips a missing protected path whose folder is missing too", () => {
		const plan = planBubblewrap(
			{ ...POLICY, network: true, readOnly: [{ path: "/repo/.git/hooks", placeholder: "folder" }] },
			kinds({ "/repo": "folder" }),
		);

		expect(plan).toEqual({ args: BASE, leftovers: [] });
	});

	it("hides a denied path that is also protected, instead of binding its contents back", () => {
		const plan = planBubblewrap(
			{
				...POLICY,
				network: true,
				denyRead: ["/repo/.git/config"],
				readOnly: [{ path: "/repo/.git/config", placeholder: "file" }],
			},
			kinds({ "/repo/.git": "folder", "/repo/.git/config": "file" }),
		);

		expect(plan.args).toEqual([
			...BASE,
			"--ro-bind",
			"/repo/.git/config",
			"/repo/.git/config",
			"--ro-bind",
			"/dev/null",
			"/repo/.git/config",
		]);
	});

	it("protects a path again when a reopened folder brings it back", () => {
		const plan = planBubblewrap(
			{
				...POLICY,
				network: true,
				denyRead: ["/work"],
				reopen: [{ path: "/work/repo", writable: true }],
				readOnly: [{ path: "/work/repo/.pi", placeholder: "folder" }],
			},
			kinds({ "/work": "folder", "/work/repo": "folder", "/work/repo/.pi": "folder" }),
		);

		expect(plan.args).toEqual([
			...BASE,
			"--ro-bind",
			"/work/repo/.pi",
			"/work/repo/.pi",
			"--perms",
			"0111",
			"--tmpfs",
			"/work",
			"--bind-try",
			"/work/repo",
			"/work/repo",
			"--ro-bind",
			"/work/repo/.pi",
			"/work/repo/.pi",
		]);
	});

	it("leaves a missing path alone when it has no placeholder", () => {
		const launcher = { path: "/usr/bin/bwrap", placeholder: "none" as const };

		expect(
			planBubblewrap({ ...POLICY, network: true, readOnly: [launcher] }, kinds({ "/usr/bin": "folder" })).args,
		).toEqual(BASE);
	});

	it("keeps a protected folder's exception writable", () => {
		const records = {
			path: "/main/.git/worktrees",
			placeholder: "folder" as const,
			except: "/main/.git/worktrees/mine",
		};

		const plan = planBubblewrap(
			{ ...POLICY, network: true, readOnly: [records] },
			kinds({ "/main/.git/worktrees": "folder" }),
		);

		expect(plan.args).toEqual([
			...BASE,
			"--ro-bind",
			"/main/.git/worktrees",
			"/main/.git/worktrees",
			"--bind-try",
			"/main/.git/worktrees/mine",
			"/main/.git/worktrees/mine",
		]);
	});

	it("brings the exception back read-only when a read-only grant reopened the folder above it", () => {
		const plan = planBubblewrap(
			{
				...POLICY,
				network: true,
				denyRead: ["/main"],
				reopen: [{ path: "/main/.git", writable: false }],
				readOnly: [{ path: "/main/.git/worktrees", placeholder: "folder", except: "/main/.git/worktrees/mine" }],
			},
			kinds({ "/main": "folder", "/main/.git/worktrees": "folder" }),
		);

		expect(plan.args.slice(-9)).toEqual([
			"--ro-bind-try",
			"/main/.git",
			"/main/.git",
			"--ro-bind",
			"/main/.git/worktrees",
			"/main/.git/worktrees",
			"--ro-bind-try",
			"/main/.git/worktrees/mine",
			"/main/.git/worktrees/mine",
		]);
	});
});
