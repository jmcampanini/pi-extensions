import type { ReviewerHost } from "./model.ts";
import type { ReviewRequest } from "./review.ts";

/** Requests and a host that the stage tests share. */
export const PLAIN: ReviewRequest = {
	id: "req-1",
	toolCallId: "call-1",
	command: "npm install",
	cwd: "/repo",
	escalation: null,
};
export const ESCALATED: ReviewRequest = {
	...PLAIN,
	escalation: { reason: "needs the registry", access: { network: true, write: ["~/.npm"], read: [] } },
};

/** A host for pipelines that hold no model stage. */
export const NO_MODEL: ReviewerHost = {
	evidence: () => [],
	trustedFiles: () => [],
	connect: () => {
		throw new Error("no model stage here");
	},
	progress: () => {},
};
