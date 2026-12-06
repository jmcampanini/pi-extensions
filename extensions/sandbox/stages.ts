import { describeAccess } from "./access.ts";
import type { ReviewContext, ReviewRequest, Stage, StageOutcome } from "./review.ts";
import { reviewWithRules } from "./rules.ts";
import type { StageSettings } from "./settings.ts";

/** The two dialogs the human stage needs. Pi's `ctx.ui` fits. */
export interface Prompter {
	select(title: string, options: string[]): Promise<string | undefined>;
	input(title: string, placeholder?: string): Promise<string | undefined>;
}

const APPROVE = "Approve";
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
			return (request, context) =>
				prompter === undefined ? { outcome: "pass" } : askHuman(prompter, request, context);
	}
}

async function askHuman(prompter: Prompter, request: ReviewRequest, context: ReviewContext): Promise<StageOutcome> {
	const access = request.escalation?.access ?? "sandbox";
	const question = [
		`Run this command with ${describeAccess(access)}?`,
		"",
		request.command,
		...(request.escalation === null ? [] : ["", `Reason: ${request.escalation.reason}`]),
		...context.map((entry) => `${entry.stage}: ${JSON.stringify(entry.data)}`),
	].join("\n");

	if ((await prompter.select(question, [APPROVE, DENY])) === APPROVE)
		return { outcome: "approve", access, reason: "approved by user" };

	const note = await prompter.input("Tell the model why (optional)");
	return { outcome: "deny", reason: note?.trim() || "denied by user" };
}
