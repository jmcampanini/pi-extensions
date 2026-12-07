import { describe, expect, it } from "vitest";
import { seatbeltProfile } from "./seatbelt.ts";

const HEAD = [
	"(version 1)",
	"(allow default)",
	'(deny mach-lookup (global-name "com.apple.coreservices.launchservicesd") (global-name "com.apple.lsd.mapdb") (global-name "com.apple.coreservices.appleevents") (global-name "com.apple.pasteboard.1"))',
	"(deny appleevent-send)",
];

describe("seatbeltProfile", () => {
	it("denies the network and every write except the writable paths", () => {
		const profile = seatbeltProfile({
			network: false,
			paths: [
				{ path: "/repo", mode: "write" },
				{ path: "/private/tmp", mode: "write" },
			],
			readOnly: [],
		});

		expect(profile.split("\n")).toEqual([
			...HEAD,
			"(deny network*)",
			"(deny file-write*)",
			'(allow file-write* (subpath "/dev"))',
			'(allow file-read* (subpath "/repo"))',
			'(allow file-write* (subpath "/repo"))',
			'(allow file-read* (subpath "/private/tmp"))',
			'(allow file-write* (subpath "/private/tmp"))',
		]);
	});

	it("names a path after every folder above it, whatever order the rules come in, and the protected paths last", () => {
		const profile = seatbeltProfile({
			network: true,
			paths: [
				{ path: "/Users/me/.ssh/known_hosts", mode: "write" },
				{ path: "/Users/me/.ssh/config", mode: "read" },
				{ path: "/Users/me/.ssh", mode: "deny" },
				{ path: "/repo", mode: "write" },
			],
			readOnly: [
				{ path: "/repo/.pi", placeholder: "folder" },
				{ path: "/repo/.git/config", placeholder: "file" },
			],
		});

		expect(profile.split("\n")).toEqual([
			...HEAD,
			"(deny file-write*)",
			'(allow file-write* (subpath "/dev"))',
			'(allow file-read* (subpath "/repo"))',
			'(allow file-write* (subpath "/repo"))',
			'(deny file-read* (subpath "/Users/me/.ssh"))',
			'(deny file-write* (subpath "/Users/me/.ssh"))',
			'(allow file-read* (subpath "/Users/me/.ssh/config"))',
			'(deny file-write* (subpath "/Users/me/.ssh/config"))',
			'(allow file-read* (subpath "/Users/me/.ssh/known_hosts"))',
			'(allow file-write* (subpath "/Users/me/.ssh/known_hosts"))',
			'(deny file-write* (subpath "/repo/.pi"))',
			'(deny file-write* (subpath "/repo/.git/config"))',
			'(deny file-write-unlink (literal "/Users/me") (literal "/Users") (literal "/Users/me/.ssh") (literal "/repo") (literal "/repo/.git"))',
		]);
	});

	it("holds in place the folders above a path that can only be read, so moving one cannot make it writable", () => {
		const profile = seatbeltProfile({
			network: true,
			paths: [
				{ path: "/repo", mode: "write" },
				{ path: "/repo/third-party/vendor", mode: "read" },
			],
			readOnly: [],
		});

		expect(profile.split("\n").at(-1)).toBe('(deny file-write-unlink (literal "/repo/third-party") (literal "/repo"))');
	});

	it("leaves a protected folder's exception out of the denial, without allowing anything there", () => {
		const profile = seatbeltProfile({
			network: true,
			paths: [{ path: "/main/.git", mode: "write" }],
			readOnly: [
				{ path: "/main/.git/worktrees", placeholder: "folder", except: "/main/.git/worktrees/mine" },
				{ path: "/main/.git/worktrees/mine/config.worktree", placeholder: "file" },
			],
		});

		expect(profile.split("\n").slice(-3)).toEqual([
			'(deny file-write* (require-all (subpath "/main/.git/worktrees") (require-not (subpath "/main/.git/worktrees/mine"))))',
			'(deny file-write* (subpath "/main/.git/worktrees/mine/config.worktree"))',
			'(deny file-write-unlink (literal "/main/.git") (literal "/main") (literal "/main/.git/worktrees/mine") (literal "/main/.git/worktrees"))',
		]);
	});

	it("escapes quotes and backslashes in a path", () => {
		const profile = seatbeltProfile({
			network: true,
			paths: [{ path: '/a "b"\\c', mode: "write" }],
			readOnly: [],
		});

		expect(profile).toContain('(subpath "/a \\"b\\"\\\\c")');
	});
});
