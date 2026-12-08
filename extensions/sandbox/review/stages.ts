import { type Prompter, reviewWithHuman } from "./human.ts";
import { type ReviewerHost, reviewWithModel } from "./model.ts";
import type { Stage } from "./review.ts";
import { reviewWithRules } from "./rules.ts";
import { reviewByDefault } from "./sandbox-by-default.ts";
import type { StageSettings } from "../settings.ts";

/** Builds the pipeline settings describe. Pass no prompter when there is no screen to ask on. */
export function buildStages(
	settings: readonly StageSettings[],
	prompter: Prompter | undefined,
	host: ReviewerHost,
): Stage[] {
	return settings.map((stage) => ({
		id: stage.id,
		onError: stage.onError,
		contextOnly: stage.contextOnly,
		review: reviewerFor(stage, prompter, host),
	}));
}

function reviewerFor(stage: StageSettings, prompter: Prompter | undefined, host: ReviewerHost): Stage["review"] {
	switch (stage.type) {
		case "rules":
			return (request) =>
				request.tool === "bash" ? reviewWithRules(stage.rules, request.command) : { outcome: "pass" };
		case "sandbox-by-default":
			return reviewByDefault;
		case "human":
			return (request, context) =>
				prompter === undefined ? { outcome: "pass" } : reviewWithHuman(prompter, request, context);
		case "model":
			return (request, context) => reviewWithModel(stage, host, request, context);
	}
}
