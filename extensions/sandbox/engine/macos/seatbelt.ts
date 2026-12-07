import { dirname } from "node:path";
import type { SandboxPolicy } from "../policy.ts";

/**
 * The Mach services every sandboxed command may look up: user and group names, group membership, file watching,
 * and the process list `pgrep` reads. The profile denies all the others, because a service runs outside the
 * sandbox and can act there for the command: LaunchServices starts programs for `open`, the pasteboard holds
 * the user's clipboard, and the security server hands out keychain secrets.
 */
const SERVICES = [
	"com.apple.system.opendirectoryd.libinfo",
	"com.apple.system.opendirectoryd.membership",
	"com.apple.FSEvents",
	"com.apple.sysmond",
];

/** The services a command with network access may look up as well: certificate checks, and DNS and proxy settings. */
const NETWORK_SERVICES = [
	"com.apple.trustd.agent",
	"com.apple.SystemConfiguration.DNSConfiguration",
	"com.apple.SystemConfiguration.configd",
];

/**
 * A `sandbox-exec` profile that gives a command the reach `policy` describes. Later rules win over earlier ones.
 * Seatbelt matches a path as it is spelled at the time of the call, so a folder above a hidden or protected path
 * must stay where it is: once moved, everything in it would be reached under a path no rule names.
 */
export function seatbeltProfile(policy: SandboxPolicy): string {
	const paths = (list: readonly string[]): string => list.map((path) => `(subpath ${quote(path)})`).join(" ");
	const rule = (action: string, list: readonly string[]): string[] =>
		list.length > 0 ? [`(${action} ${paths(list)})`] : [];

	const services = policy.network ? [...SERVICES, ...NETWORK_SERVICES] : SERVICES;
	const held = [...new Set([...policy.denyRead, ...policy.readOnly.map((kept) => kept.path)].flatMap(foldersAbove))];

	return [
		"(version 1)",
		"(allow default)",
		"(deny mach-lookup)",
		`(allow mach-lookup ${services.map((name) => `(global-name ${quote(name)})`).join(" ")})`,
		"(deny appleevent-send)",
		...(policy.network ? [] : ["(deny network*)"]),
		"(deny file-write*)",
		`(allow file-write* ${paths(["/dev", ...policy.write])})`,
		...rule("deny file-read*", policy.denyRead),
		...rule("deny file-write*", policy.denyRead),
		...rule(
			"allow file-read*",
			policy.reopen.map((reopened) => reopened.path),
		),
		...rule(
			"allow file-write*",
			policy.reopen.filter((reopened) => reopened.writable).map((reopened) => reopened.path),
		),
		...policy.readOnly.map(({ path, except }) =>
			except === undefined
				? `(deny file-write* (subpath ${quote(path)}))`
				: `(deny file-write* (require-all (subpath ${quote(path)}) (require-not (subpath ${quote(except)}))))`,
		),
		...(held.length > 0
			? [`(deny file-write-unlink ${held.map((path) => `(literal ${quote(path)})`).join(" ")})`]
			: []),
	].join("\n");
}

function foldersAbove(path: string): string[] {
	const parent = dirname(path);
	return parent === dirname(parent) ? [] : [parent, ...foldersAbove(parent)];
}

function quote(text: string): string {
	return `"${text.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}
