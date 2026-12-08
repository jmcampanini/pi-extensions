import type { ReviewerHost } from "./model.ts";
import type { ReviewRequest } from "./review.ts";

/** Requests and a host that the stage tests share. */
export const PLAIN: ReviewRequest & { tool: "bash" } = {
	id: "req-1",
	toolCallId: "call-1",
	tool: "bash",
	command: "npm install",
	cwd: "/repo",
	escalation: null,
};
export const ESCALATED: ReviewRequest & { tool: "bash" } = {
	...PLAIN,
	escalation: { reason: "needs the registry", access: { network: true, write: ["~/.npm"], read: [] } },
};

/** An edit of a file the sandbox keeps read-only. */
export const EDIT: ReviewRequest & { tool: "edit" } = {
	id: "req-2",
	toolCallId: "call-2",
	tool: "edit",
	path: "/repo/vendor/retry.js",
	patch: "*** Begin Patch\n*** Update File: /repo/vendor/retry.js\n@@\n-delay: 100\n+delay: 250\n*** End Patch",
	cwd: "/repo",
	access: { network: false, write: ["/repo/vendor/retry.js"], read: [] },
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
