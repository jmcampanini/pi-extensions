import { describe, expect, it } from "vitest";
import { seatbeltProfile } from "./seatbelt.ts";

describe("seatbeltProfile", () => {
	it("denies the network, every write except the write paths, and every Mach service except a few", () => {
		const profile = seatbeltProfile({
			network: false,
			write: ["/repo", "/private/tmp"],
			denyRead: [],
			reopen: [],
			readOnly: [],
		});

		expect(profile).toBe(
			[
				"(version 1)",
				"(allow default)",
				"(deny mach-lookup)",
				'(allow mach-lookup (global-name "com.apple.system.opendirectoryd.libinfo") (global-name "com.apple.system.opendirectoryd.membership") (global-name "com.apple.FSEvents") (global-name "com.apple.sysmond"))',
				"(deny appleevent-send)",
				"(deny network*)",
				"(deny file-write*)",
				'(allow file-write* (subpath "/dev") (subpath "/repo") (subpath "/private/tmp"))',
			].join("\n"),
		);
	});

	it("allows more Mach services with network access, and puts each exception after the rule it overrides", () => {
		const profile = seatbeltProfile({
			network: true,
			write: ["/repo", "/Users/me/.ssh/known_hosts"],
			denyRead: ["/Users/me/.ssh"],
			reopen: [
				{ path: "/Users/me/.ssh/known_hosts", writable: true },
				{ path: "/Users/me/.ssh/config", writable: false },
			],
			readOnly: [
				{ path: "/repo/.pi", placeholder: "folder" },
				{ path: "/repo/.git/config", placeholder: "file" },
			],
		});

		expect(profile).toBe(
			[
				"(version 1)",
				"(allow default)",
				"(deny mach-lookup)",
				'(allow mach-lookup (global-name "com.apple.system.opendirectoryd.libinfo") (global-name "com.apple.system.opendirectoryd.membership") (global-name "com.apple.FSEvents") (global-name "com.apple.sysmond") (global-name "com.apple.trustd.agent") (global-name "com.apple.SystemConfiguration.DNSConfiguration") (global-name "com.apple.SystemConfiguration.configd"))',
				"(deny appleevent-send)",
				"(deny file-write*)",
				'(allow file-write* (subpath "/dev") (subpath "/repo") (subpath "/Users/me/.ssh/known_hosts"))',
				'(deny file-read* (subpath "/Users/me/.ssh"))',
				'(deny file-write* (subpath "/Users/me/.ssh"))',
				'(allow file-read* (subpath "/Users/me/.ssh/known_hosts") (subpath "/Users/me/.ssh/config"))',
				'(allow file-write* (subpath "/Users/me/.ssh/known_hosts"))',
				'(deny file-write* (subpath "/repo/.pi"))',
				'(deny file-write* (subpath "/repo/.git/config"))',
				'(deny file-write-unlink (literal "/Users/me") (literal "/Users") (literal "/repo") (literal "/repo/.git"))',
			].join("\n"),
		);
	});

	it("leaves a protected folder's exception out of the denial, without allowing anything there", () => {
		const profile = seatbeltProfile({
			network: true,
			write: ["/main/.git"],
			denyRead: [],
			reopen: [],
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
		const profile = seatbeltProfile({ network: true, write: ['/a "b"\\c'], denyRead: [], reopen: [], readOnly: [] });

		expect(profile).toContain('(subpath "/a \\"b\\"\\\\c")');
	});
});
