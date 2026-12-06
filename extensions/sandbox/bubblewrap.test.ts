import { describe, expect, it } from "vitest";
import { type PathKind, planBubblewrap } from "./bubblewrap.ts";
import type { SandboxPolicy } from "./policy.ts";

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

	it("keeps a protected path read-only after the write paths, and blocks creating one that is missing", () => {
		const plan = planBubblewrap(
			{ ...POLICY, network: true, write: ["/repo"], readOnly: ["/repo/.pi", "/repo/.git/hooks", "/repo/.git/config"] },
			kinds({ "/repo": "folder", "/repo/.git": "folder", "/repo/.git/config": "file" }),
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
				"--tmpfs",
				"/repo/.git/hooks",
				"--remount-ro",
				"/repo/.git/hooks",
				"--ro-bind",
				"/repo/.git/config",
				"/repo/.git/config",
			],
			leftovers: ["/repo/.pi", "/repo/.git/hooks"],
		});
	});

	it("skips a missing protected path whose folder is missing too", () => {
		const plan = planBubblewrap(
			{ ...POLICY, network: true, readOnly: ["/repo/.git/hooks"] },
			kinds({ "/repo": "folder" }),
		);

		expect(plan).toEqual({ args: BASE, leftovers: [] });
	});
});
