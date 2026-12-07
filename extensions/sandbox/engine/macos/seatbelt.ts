import { dirname } from "node:path";
import { type SandboxPolicy, shallowFirst } from "../policy.ts";

/**
 * Mach services through which a command could ask macOS to start a program outside the sandbox: LaunchServices,
 * which `open` uses, and Apple Events. The profile allows by default, so this closes the routes with a name and
 * leaves others, such as launchd's own, open. The pasteboard is closed with them, because `pbcopy` empties the
 * user's clipboard before it stalls on the others.
 */
const CLOSED_SERVICES = [
	"com.apple.coreservices.launchservicesd",
	"com.apple.lsd.mapdb",
	"com.apple.coreservices.appleevents",
	"com.apple.pasteboard.1",
];

/**
 * A `sandbox-exec` profile that gives a command the reach `policy` describes. Later rules win over earlier ones,
 * so every path is named after the folders above it, and the protected paths last.
 * Seatbelt matches a path as it is spelled at the time of the call, so a folder above a path a command cannot
 * write must stay where it is: once moved, everything in it would be reached under a path no rule names.
 */
export function seatbeltProfile(policy: SandboxPolicy): string {
	const subpath = (path: string): string => `(subpath ${quote(path)})`;

	const rules = shallowFirst(policy.paths);
	const fixed = [...rules.filter((rule) => rule.mode !== "write"), ...policy.readOnly].map((entry) => entry.path);
	const held = [...new Set(fixed.flatMap(foldersAbove))];

	return [
		"(version 1)",
		"(allow default)",
		`(deny mach-lookup ${CLOSED_SERVICES.map((name) => `(global-name ${quote(name)})`).join(" ")})`,
		"(deny appleevent-send)",
		...(policy.network ? [] : ["(deny network*)"]),
		"(deny file-write*)",
		`(allow file-write* ${subpath("/dev")})`,
		...rules.flatMap(({ path, mode }) => [
			`(${mode === "deny" ? "deny" : "allow"} file-read* ${subpath(path)})`,
			`(${mode === "write" ? "allow" : "deny"} file-write* ${subpath(path)})`,
		]),
		...policy.readOnly.map(({ path, except }) =>
			except === undefined
				? `(deny file-write* ${subpath(path)})`
				: `(deny file-write* (require-all ${subpath(path)} (require-not ${subpath(except)})))`,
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
