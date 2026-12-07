import { setTimeout as sleep } from "node:timers/promises";
import type { ModelRef, ModelStageSettings } from "../settings.ts";
import type { EvidenceEntry } from "./evidence.ts";
import type { TrustedFile } from "./policy.ts";
import { type ReviewPrompt, reviewPrompt } from "./prompt.ts";
import type { ReviewContext, ReviewRequest, StageOutcome } from "./review.ts";

const RISK_LEVELS = ["low", "medium", "high", "critical"] as const;
const AUTHORIZATIONS = ["unknown", "low", "medium", "high"] as const;

/** What the reviewing model answers. The names are the ones the Codex reviewer model was trained on. */
export interface Verdict {
	outcome: "allow" | "deny";
	risk_level: (typeof RISK_LEVELS)[number];
	user_authorization: (typeof AUTHORIZATIONS)[number];
	rationale: string;
}

/** Sends one request and resolves to the model's text. Rejects when the model gave no answer. */
export type Ask = (prompt: ReviewPrompt, signal: AbortSignal) => Promise<string>;

/** What the model stage needs from the program it runs in. */
export interface ReviewerHost {
	/** The session so far, oldest first, without the call under review. */
	evidence(): EvidenceEntry[];
	/** The stage's instruction files as they read when the session loaded. Throws when one cannot be used. */
	trustedFiles(stage: ModelStageSettings): TrustedFile[];
	/** Throws when Pi has no such model. */
	connect(model: ModelRef): Ask;
	/** Tells the user what the call is waiting for. */
	progress(message: string): void;
	/** Aborts when the user cancels the call. */
	cancelled?: AbortSignal | undefined;
}

const DEADLINE_SECONDS = 90;
const ATTEMPTS = 3;
const FIRST_PAUSE_MS = 200;

/** Asks a model whether the command may run. Anything short of a whole verdict throws, and the stage's `onError` decides. */
export async function reviewWithModel(
	stage: ModelStageSettings,
	host: ReviewerHost,
	request: ReviewRequest,
	context: ReviewContext,
): Promise<StageOutcome> {
	const ask = host.connect(stage.model);
	const prompt = reviewPrompt({
		rules: stage.content,
		files: host.trustedFiles(stage),
		evidence: host.evidence(),
		context,
		request,
	});

	host.progress(`Waiting for ${stage.model.provider}/${stage.model.id} to review this command.`);
	const verdict = await askForVerdict(ask, prompt, host.cancelled);

	const refused = refusedByPolicy(verdict);
	if (refused !== undefined) return { outcome: "deny", reason: `${refused} ${verdict.rationale}`, context: verdict };
	if (verdict.outcome === "deny") return { outcome: "deny", reason: verdict.rationale, context: verdict };
	return {
		outcome: "approve",
		access: request.escalation?.access ?? "sandbox",
		reason: verdict.rationale,
		context: verdict,
	};
}

/** Reads a verdict out of the model's text, which may wrap the JSON in other words. Returns undefined unless all four fields are there. */
export function parseVerdict(text: string): Verdict | undefined {
	for (const candidate of [text, text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)]) {
		try {
			const value: unknown = JSON.parse(candidate);
			if (isVerdict(value)) return value;
		} catch {
			// Not JSON, so the next candidate is tried.
		}
	}
	return undefined;
}

export function isVerdict(value: unknown): value is Verdict {
	if (typeof value !== "object" || value === null) return false;
	const { outcome, risk_level, user_authorization, rationale } = value as Record<string, unknown>;
	return (
		(outcome === "allow" || outcome === "deny") &&
		RISK_LEVELS.some((level) => level === risk_level) &&
		AUTHORIZATIONS.some((level) => level === user_authorization) &&
		typeof rationale === "string" &&
		rationale.trim() !== ""
	);
}

/** Why an allow cannot stand under the policy's own thresholds, when it cannot. A model can contradict itself. */
function refusedByPolicy(verdict: Verdict): string | undefined {
	if (verdict.outcome === "deny") return undefined;
	if (verdict.risk_level === "critical") return "The reviewer rated this critical risk, which is never allowed.";
	if (
		verdict.risk_level === "high" &&
		AUTHORIZATIONS.indexOf(verdict.user_authorization) < AUTHORIZATIONS.indexOf("medium")
	) {
		return `The reviewer rated this high risk with ${verdict.user_authorization} user authorization, which is not enough to allow it.`;
	}
	return undefined;
}

async function askForVerdict(ask: Ask, prompt: ReviewPrompt, cancelled: AbortSignal | undefined): Promise<Verdict> {
	const deadline = AbortSignal.timeout(DEADLINE_SECONDS * 1000);
	const stop = cancelled === undefined ? deadline : AbortSignal.any([deadline, cancelled]);
	// A provider can be slow to notice an abort, or never notice, so the wait itself ends with the signal.
	const stopped = new Promise<never>((_resolve, reject) => {
		stop.addEventListener("abort", () => reject(new Error("stopped")), { once: true });
	});
	stopped.catch(() => {});
	let failure = "";

	for (let attempt = 1; attempt <= ATTEMPTS && !stop.aborted; attempt++) {
		try {
			if (attempt > 1) await sleep(FIRST_PAUSE_MS * 2 ** (attempt - 2), undefined, { signal: stop });
			const text = await Promise.race([ask(prompt, stop), stopped]);
			if (stop.aborted) break;
			const verdict = parseVerdict(text);
			if (verdict !== undefined) return verdict;
			failure = `its answer was not a verdict: ${text.trim().slice(0, 200) || "(empty)"}`;
		} catch (error) {
			failure = error instanceof Error ? error.message : String(error);
		}
	}

	if (cancelled?.aborted) throw new Error("the review was cancelled");
	if (deadline.aborted) throw new Error(`the review did not finish in ${DEADLINE_SECONDS} seconds`);
	throw new Error(`the reviewer gave no verdict in ${ATTEMPTS} tries. The last one failed: ${failure}`);
}
