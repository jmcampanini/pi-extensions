import type { Access, SpecificAccess } from "../access.ts";

/** What the model asked for beyond the default sandbox, and why. */
export interface Escalation {
	reason: string;
	access: "full" | SpecificAccess;
}

/**
 * One tool call waiting for a decision. Stages read it and never change it. Every bash call is reviewed, with
 * what the model asked for, if anything. A file tool's call is reviewed only when it needs more than the sandbox
 * gives, and then the access it needs is known from the file it names.
 */
export type ReviewRequest = { id: string; toolCallId: string; cwd: string } & (
	| { tool: "bash"; command: string; escalation: Escalation | null }
	/** `path` is the file with every link resolved, and `patch` is the change in the format of Codex's apply_patch. */
	| { tool: "write" | "edit"; path: string; patch: string; access: "full" | SpecificAccess }
);

/** What a request asks for. */
export function accessAsked(request: ReviewRequest): Access {
	return request.tool === "bash" ? (request.escalation?.access ?? "sandbox") : request.access;
}

/** Any outcome may leave `context` for later stages and for the saved decision. */
export type StageOutcome =
	/** `keepPaths` asks that the paths in `access` stay open for the rest of the session. */
	| { outcome: "approve"; access: Access; reason: string; keepPaths?: true; context?: unknown }
	| { outcome: "deny"; reason: string; context?: unknown }
	| { outcome: "pass"; context?: unknown };

/** What one earlier stage left for later stages. The pipeline never looks inside `data`. */
export interface ContextEntry {
	stage: string;
	data: unknown;
}

export type ReviewContext = readonly ContextEntry[];

export interface Stage {
	id: string;
	/** What a thrown error counts as. A stage that only informs never denies, so its error is left as context either way. */
	onError: "deny" | "pass";
	/** A stage that only informs later stages: its approve or deny is recorded as context and the review goes on. */
	contextOnly: boolean;
	review(request: ReviewRequest, context: ReviewContext): StageOutcome | Promise<StageOutcome>;
}

export type Decision = { requestId: string; decidedBy: string; reason: string; context: ContextEntry[] } & (
	| { decision: "approve"; access: Access; keepPaths?: true }
	/** `failed` marks a denial that nobody's judgment made: a stage failed, alone or on the way to no decision. */
	| { decision: "deny"; failed?: true }
);

/** `decidedBy` of a denial no stage made. */
export const PIPELINE = "pipeline";

/** Runs the stages in order until one decides. A review no stage decides is denied. */
export async function review(request: ReviewRequest, stages: readonly Stage[]): Promise<Decision> {
	const context: ContextEntry[] = [];
	const decided = { requestId: request.id, context };
	const failures: string[] = [];

	for (const stage of stages) {
		const { outcome, failure } = await outcomeOf(stage, request, context);
		if (failure !== undefined) failures.push(`The ${stage.id} stage failed: ${sentence(failure)}`);

		if (stage.contextOnly && outcome.outcome !== "pass") {
			context.push({ stage: stage.id, data: outcome });
			continue;
		}
		if (outcome.context !== undefined) context.push({ stage: stage.id, data: outcome.context });
		if (outcome.outcome === "approve") {
			return {
				...decided,
				decision: "approve",
				decidedBy: stage.id,
				reason: outcome.reason,
				access: outcome.access,
				...(outcome.keepPaths === true ? { keepPaths: true } : {}),
			};
		}
		if (outcome.outcome === "deny") {
			return {
				...decided,
				decision: "deny",
				decidedBy: stage.id,
				reason: outcome.reason,
				...(failure === undefined ? {} : { failed: true }),
			};
		}
	}

	return {
		...decided,
		decision: "deny",
		decidedBy: PIPELINE,
		reason: ["No stage decided.", ...failures].join(" "),
		...(failures.length === 0 ? {} : { failed: true }),
	};
}

/** A stage's outcome, with what it threw when the outcome only stands in for a failure. */
async function outcomeOf(
	stage: Stage,
	request: ReviewRequest,
	context: ReviewContext,
): Promise<{ outcome: StageOutcome; failure?: string }> {
	try {
		return { outcome: await stage.review(request, context) };
	} catch (error) {
		const failure = error instanceof Error ? error.message : String(error);
		const message = `The stage failed: ${failure}`;
		return {
			failure,
			outcome:
				stage.onError === "deny" && !stage.contextOnly
					? { outcome: "deny", reason: message }
					: { outcome: "pass", context: { error: message } },
		};
	}
}

function sentence(text: string): string {
	return /[.!?]$/.test(text) ? text : `${text}.`;
}
