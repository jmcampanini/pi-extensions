import type { Access, SpecificAccess } from "../access.ts";

/** What the model asked for beyond the default sandbox, and why. */
export interface Escalation {
	reason: string;
	access: "full" | SpecificAccess;
	/** Whether the sandbox gives all of `access` as it is, so that nobody needs to be asked for it. */
	alreadyOpen: boolean;
}

/** One bash call waiting for a decision. Stages read it and never change it. */
export interface ReviewRequest {
	id: string;
	toolCallId: string;
	command: string;
	cwd: string;
	escalation: Escalation | null;
}

export type StageOutcome =
	/** `keepPaths` asks that the paths in `access` stay open for the rest of the session. */
	| { outcome: "approve"; access: Access; reason: string; keepPaths?: true }
	| { outcome: "deny"; reason: string }
	| { outcome: "pass"; context?: unknown };

/** What one earlier stage left for later stages. The pipeline never looks inside `data`. */
export interface ContextEntry {
	stage: string;
	data: unknown;
}

export type ReviewContext = readonly ContextEntry[];

export interface Stage {
	id: string;
	/** What a thrown error counts as. */
	onError: "deny" | "pass";
	/** A stage that only informs later stages: its approve or deny is recorded as context and the review goes on. */
	contextOnly: boolean;
	review(request: ReviewRequest, context: ReviewContext): StageOutcome | Promise<StageOutcome>;
}

export type Decision = { requestId: string; decidedBy: string; reason: string; context: ContextEntry[] } & (
	| { decision: "approve"; access: Access; keepPaths?: true }
	| { decision: "deny" }
);

/** `decidedBy` of a denial no stage made. */
export const PIPELINE = "pipeline";

/** Runs the stages in order until one decides. A review no stage decides is denied. */
export async function review(request: ReviewRequest, stages: readonly Stage[]): Promise<Decision> {
	const context: ContextEntry[] = [];
	const decided = { requestId: request.id, context };

	for (const stage of stages) {
		const outcome = await outcomeOf(stage, request, context);

		if (outcome.outcome === "pass") {
			if (outcome.context !== undefined) context.push({ stage: stage.id, data: outcome.context });
		} else if (stage.contextOnly) {
			context.push({ stage: stage.id, data: outcome });
		} else if (outcome.outcome === "approve") {
			return {
				...decided,
				decision: "approve",
				decidedBy: stage.id,
				reason: outcome.reason,
				access: outcome.access,
				...(outcome.keepPaths === true ? { keepPaths: true } : {}),
			};
		} else {
			return { ...decided, decision: "deny", decidedBy: stage.id, reason: outcome.reason };
		}
	}

	return { ...decided, decision: "deny", decidedBy: PIPELINE, reason: "No stage decided." };
}

async function outcomeOf(stage: Stage, request: ReviewRequest, context: ReviewContext): Promise<StageOutcome> {
	try {
		return await stage.review(request, context);
	} catch (error) {
		const message = `The stage failed: ${error instanceof Error ? error.message : String(error)}`;
		return stage.onError === "deny"
			? { outcome: "deny", reason: message }
			: { outcome: "pass", context: { error: message } };
	}
}
