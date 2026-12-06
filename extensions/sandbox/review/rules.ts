import { type Access, combineAccess } from "../access.ts";
import type { StageOutcome } from "./review.ts";
import { readCommandLine } from "./shell.ts";

/** Matches any command that starts with `words`. */
export type Rule = { words: string[] } & (
	| { outcome: "approve"; access: Access }
	| { outcome: "deny"; reason?: string }
	/** Harmless next to an approved command, and never a reason to approve a line by itself. */
	| { outcome: "helper" }
);

/**
 * Denies a line when any command in it matches a deny rule. Approves a plain line when at least one command
 * matches an approve rule and every other command matches an approve or helper rule, with everything the
 * matching approve rules grant.
 */
export function reviewWithRules(rules: readonly Rule[], command: string): StageOutcome {
	const line = readCommandLine(command);
	const matching = line.commands.map((words) => rules.filter((rule) => startsWith(words, rule.words)));

	const denying = matching.flat().find((rule) => rule.outcome === "deny");
	if (denying !== undefined)
		return { outcome: "deny", reason: denying.reason ?? `The command matches the rule ${name(denying)}.` };
	if (!line.plain) return { outcome: "pass" };

	const approving = new Set<Rule & { outcome: "approve" }>();
	for (const matches of matching) {
		const approvals = matches.filter((rule) => rule.outcome === "approve");
		if (approvals.length === 0 && !matches.some((rule) => rule.outcome === "helper")) return { outcome: "pass" };
		for (const rule of approvals) approving.add(rule);
	}
	if (approving.size === 0) return { outcome: "pass" };

	const granted = [...approving];
	return {
		outcome: "approve",
		access: granted.map((rule) => rule.access).reduce(combineAccess),
		reason: `matches ${granted.length === 1 ? "rule" : "rules"} ${granted.map(name).join(", ")}`,
	};
}

function startsWith(words: readonly string[], prefix: readonly string[]): boolean {
	return prefix.length <= words.length && prefix.every((word, index) => words[index] === word);
}

function name(rule: Rule): string {
	return rule.words.join(" ");
}
