import type { SandboxPolicy } from "./policy.ts";

/** A `sandbox-exec` profile that gives a command the reach `policy` describes. Later rules win over earlier ones. */
export function seatbeltProfile(policy: SandboxPolicy): string {
	const paths = (list: readonly string[]): string => list.map((path) => `(subpath ${quote(path)})`).join(" ");
	const rule = (action: string, list: readonly string[]): string[] =>
		list.length > 0 ? [`(${action} ${paths(list)})`] : [];

	return [
		"(version 1)",
		"(allow default)",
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
		...rule(
			"deny file-write*",
			policy.readOnly.map((kept) => kept.path),
		),
	].join("\n");
}

function quote(path: string): string {
	return `"${path.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}
