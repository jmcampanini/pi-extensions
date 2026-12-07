import { type Access, describeAccess } from "../access.ts";
import type { ReviewContext, ReviewRequest, Stage, StageOutcome } from "./review.ts";
import { reviewWithRules } from "./rules.ts";
import type { StageSettings } from "../settings.ts";

/** The two dialogs the human stage needs. Each resolves to undefined when the user dismisses it. */
export interface Prompter {
	select(title: string, options: string[]): Promise<string | undefined>;
	input(title: string, placeholder?: string): Promise<string | undefined>;
}

const APPROVE = "Approve";
const APPROVE_AND_KEEP = "Approve, and keep the paths for this session";
const DENY = "Deny";

/** Builds the pipeline settings describe. Pass no prompter when there is no screen to ask on. */
export function buildStages(settings: readonly StageSettings[], prompter: Prompter | undefined): Stage[] {
	return settings.map((stage) => ({
		id: stage.id,
		onError: stage.onError,
		contextOnly: stage.contextOnly,
		review: reviewerFor(stage, prompter),
	}));
}

function reviewerFor(stage: StageSettings, prompter: Prompter | undefined): Stage["review"] {
	switch (stage.type) {
		case "rules":
			return (request) => reviewWithRules(stage.rules, request.command);
		case "sandbox-by-default":
			return (request) =>
				request.escalation === null
					? { outcome: "approve", access: "sandbox", reason: "no escalation asked" }
					: { outcome: "pass" };
		case "human":
			return (request, context) => {
				if (request.escalation?.alreadyOpen === true) {
					return { outcome: "approve", access: "sandbox", reason: "the sandbox already gives what was asked" };
				}
				return prompter === undefined ? { outcome: "pass" } : askHuman(prompter, request, context);
			};
	}
}

async function askHuman(prompter: Prompter, request: ReviewRequest, context: ReviewContext): Promise<StageOutcome> {
	const access = request.escalation?.access ?? "sandbox";
	const shown = context.slice(0, 5);
	const hiddenNotes = context.length - shown.length;
	const question = [
		...asked(access),
		"",
		clip(request.command, 10, 600),
		...(request.escalation === null ? [] : ["", `Reason: ${clip(request.escalation.reason, 3, 300)}`]),
		...shown.map((entry) => `${entry.stage}: ${clip(JSON.stringify(entry.data), 1, 200)}`),
		...(hiddenNotes > 0 ? [`… ${hiddenNotes} more notes from earlier stages not shown here`] : []),
	].join("\n");

	const namesPaths = typeof access === "object" && access.write.length + access.read.length > 0;
	const choice = await prompter.select(question, namesPaths ? [APPROVE, APPROVE_AND_KEEP, DENY] : [APPROVE, DENY]);
	if (choice === APPROVE) return { outcome: "approve", access, reason: "approved by user" };
	if (choice === APPROVE_AND_KEEP) {
		return { outcome: "approve", access, reason: "approved by user for the session", keepPaths: true };
	}
	if (choice === undefined) return { outcome: "deny", reason: "The user dismissed the question." };

	const note = await prompter.input("Tell the model why (optional)");
	return { outcome: "deny", reason: note?.trim() || "The user denied the request without a note." };
}

/** What is asked, on one line, or with each thing on a line of its own when there are several to read through. */
function asked(access: Access): string[] {
	const extras =
		typeof access === "string"
			? []
			: [
					...(access.network ? ["network"] : []),
					...access.write.map((path) => `write ${path}`),
					...access.read.map((path) => `read ${path}`),
				];
	if (extras.length < 2) return [`Run this command with ${describeAccess(access)}?`];
	return ["Run this command with the sandbox plus all of this?", ...extras.map((extra) => `  ${extra}`)];
}

/** Cuts text so the question and the choices stay on screen with it. The whole command is in the tool call itself. */
function clip(text: string, maxLines: number, maxChars: number): string {
	const lines = text.split("\n");
	const kept = lines.slice(0, maxLines).join("\n").slice(0, maxChars);
	if (kept.length === text.length) return text;

	const hiddenLines = lines.length - kept.split("\n").length;
	const hidden = hiddenLines > 0 ? `${hiddenLines} more lines` : `${text.length - kept.length} more characters`;
	return `${kept}\n… ${hidden} not shown here`;
}
