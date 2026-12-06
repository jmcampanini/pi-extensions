import { describe, expect, it } from "vitest";
import { seatbeltProfile } from "./seatbelt.ts";

describe("seatbeltProfile", () => {
	it("denies the network and every write except the write paths", () => {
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
				"(deny network*)",
				"(deny file-write*)",
				'(allow file-write* (subpath "/dev") (subpath "/repo") (subpath "/private/tmp"))',
			].join("\n"),
		);
	});

	it("puts each exception after the rule it overrides, and the protected paths last", () => {
		const profile = seatbeltProfile({
			network: true,
			write: ["/repo", "/Users/me/.ssh/known_hosts"],
			denyRead: ["/Users/me/.ssh"],
			reopen: [
				{ path: "/Users/me/.ssh/known_hosts", writable: true },
				{ path: "/Users/me/.ssh/config", writable: false },
			],
			readOnly: [
				{ path: "/repo/.pi", kind: "folder" },
				{ path: "/repo/.git/config", kind: "file" },
			],
		});

		expect(profile).toBe(
			[
				"(version 1)",
				"(allow default)",
				"(deny file-write*)",
				'(allow file-write* (subpath "/dev") (subpath "/repo") (subpath "/Users/me/.ssh/known_hosts"))',
				'(deny file-read* (subpath "/Users/me/.ssh"))',
				'(deny file-write* (subpath "/Users/me/.ssh"))',
				'(allow file-read* (subpath "/Users/me/.ssh/known_hosts") (subpath "/Users/me/.ssh/config"))',
				'(allow file-write* (subpath "/Users/me/.ssh/known_hosts"))',
				'(deny file-write* (subpath "/repo/.pi") (subpath "/repo/.git/config"))',
			].join("\n"),
		);
	});

	it("escapes quotes and backslashes in a path", () => {
		const profile = seatbeltProfile({ network: true, write: ['/a "b"\\c'], denyRead: [], reopen: [], readOnly: [] });

		expect(profile).toContain('(subpath "/a \\"b\\"\\\\c")');
	});
});
