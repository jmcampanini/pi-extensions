import { describe, expect, it } from "vitest";
import { sandboxBlockHint } from "./hint.ts";

const RETRY = "Re-send with an escalation if the command needs more access.";

describe("sandboxBlockHint", () => {
	it.each([
		["npm error EACCES: permission denied, mkdir '/home/me/.npm/_cacache'", "/home/me/.npm/_cacache"],
		["touch: cannot touch '/home/me/x': Read-only file system", "/home/me/x"],
		["ls: cannot open directory '/home/me/.ssh': Permission denied", "/home/me/.ssh"],
		["bash: line 1: /repo/.git/hooks/pre-commit: Read-only file system", "/repo/.git/hooks/pre-commit"],
		["cp: cannot create regular file '/etc/hosts.': Operation not permitted", "/etc/hosts"],
		["/bin/bash: line 1: /repo/.git/config: Read-only file system", "/repo/.git/config"],
		["/bin/bash: /Users/me/outside.txt: Operation not permitted", "/Users/me/outside.txt"],
		["error: could not write config file /repo/.git/config: Device or resource busy", "/repo/.git/config"],
	])("names the blocked path in %j", (line, path) => {
		expect(sandboxBlockHint(`building\n${line}\ndone`, { network: false })).toBe(
			`This looks like a sandbox block on ${path}. ${RETRY}`,
		);
	});

	it.each(["fatal: Permission denied", "/bin/bash: line 1: .pi/settings.json: Read-only file system"])(
		"gives the hint without a path when the error names no absolute one, as in %j",
		(line) => {
			expect(sandboxBlockHint(line, { network: false })).toBe(`This looks like a sandbox block. ${RETRY}`);
		},
	);

	it.each([
		"curl: (6) Could not resolve host: example.com",
		"curl: (7) Failed to connect to example.com:443 after 18 ms: Could not connect to server",
		"npm error code EAI_AGAIN\nnpm error request to https://registry.npmjs.org/vitest failed",
		"ssh: connect to host example.com port 22: Network is unreachable",
		"curl: (7) Failed to connect to 93.184.215.14 port 80 after 0 ms: Couldn't connect to server",
		"urllib.error.URLError: <urlopen error [Errno 8] nodename nor servname provided, or not known>",
	])("points at the network for %j", (output) => {
		expect(sandboxBlockHint(output, { network: false })).toBe(
			`This looks like a sandbox block on the network. ${RETRY}`,
		);
	});

	it("does not blame the sandbox for a network error when the sandbox has the network", () => {
		expect(sandboxBlockHint("curl: (6) Could not resolve host: example.com", { network: true })).toBeUndefined();
	});

	it("stays quiet for an ordinary failure", () => {
		expect(sandboxBlockHint("FAIL src/a.test.ts\nexpected 1 to be 2", { network: false })).toBeUndefined();
	});
});
