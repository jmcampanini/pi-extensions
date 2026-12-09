import type { ReviewRequest, StageOutcome } from "./review.ts";

/** Approves a command nobody escalated, to run in the default sandbox, and passes on every request for more. */
export function reviewByDefault(request: ReviewRequest): StageOutcome {
	return request.tool === "bash" && request.escalation === null
		? { outcome: "approve", access: "sandbox", reason: "no escalation asked" }
		: { outcome: "pass" };
}
