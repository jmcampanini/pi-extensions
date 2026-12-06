import { describe, expect, it } from "vitest";
import type { ReviewRequest } from "./review.ts";
import { DEFAULT_SANDBOX_SETTINGS } from "./settings.ts";
import { buildStages, type Prompter } from "./stages.ts";

const PLAIN: ReviewRequest = {
	id: "req-1",
	toolCallId: "call-1",
	command: "npm install",
	cwd: "/repo",
	escalation: null,
};
const ESCALATED: ReviewRequest = {
	...PLAIN,
	escalation: { reason: "needs the registry", access: { network: true, write: ["~/.npm"], read: [] } },
};

function human(answers: { select?: string; input?: string }) {
	const asked: { select: string[]; input: string[] } = { select: [], input: [] };
	const prompter: Prompter = {
		select: async (title) => {
			asked.select.push(title);
			return answers.select;
		},
		input: async (title) => {
			asked.input.push(title);
			return answers.input;
		},
	};
	const [stage] = buildStages([{ id: "human", type: "human", onError: "deny", contextOnly: false }], prompter);
	return { stage: stage!, asked };
}

describe("the sandbox-by-default stage", () => {
	const [stage] = buildStages(DEFAULT_SANDBOX_SETTINGS.stages, undefined);

	it("approves a command nobody escalated to run in the sandbox", async () => {
		expect(await stage!.review(PLAIN, [])).toEqual({
			outcome: "approve",
			access: "sandbox",
			reason: "no escalation asked",
		});
	});

	it("passes an escalation on", async () => {
		expect(await stage!.review(ESCALATED, [])).toEqual({ outcome: "pass" });
	});
});

describe("the human stage", () => {
	it("shows the command, the access asked, the reason, and what earlier stages left", async () => {
		const { stage, asked } = human({ select: "Approve" });

		const outcome = await stage.review(ESCALATED, [{ stage: "classifier", data: { risk: "low" } }]);

		expect(asked.select).toEqual([
			'Run this command with the sandbox plus network; write ~/.npm?\n\nnpm install\n\nReason: needs the registry\nclassifier: {"risk":"low"}',
		]);
		expect(outcome).toEqual({ outcome: "approve", access: ESCALATED.escalation!.access, reason: "approved by user" });
		expect(asked.input).toEqual([]);
	});

	it("denies with the note the user types", async () => {
		const { stage } = human({ select: "Deny", input: "  Use the lockfile versions.  " });

		expect(await stage.review(ESCALATED, [])).toEqual({ outcome: "deny", reason: "Use the lockfile versions." });
	});

	it("denies without a note when the user leaves the note empty or dismisses it", async () => {
		expect(await human({ select: "Deny", input: "" }).stage.review(ESCALATED, [])).toEqual({
			outcome: "deny",
			reason: "denied by user",
		});
		expect(await human({ select: "Deny" }).stage.review(ESCALATED, [])).toEqual({
			outcome: "deny",
			reason: "denied by user",
		});
	});

	it("denies without asking for a note when the user dismisses the question", async () => {
		const { stage, asked } = human({});

		expect(await stage.review(ESCALATED, [])).toEqual({ outcome: "deny", reason: "dismissed by user" });
		expect(asked.input).toEqual([]);
	});

	it("passes when there is no screen to ask on", async () => {
		const [stage] = buildStages([{ id: "human", type: "human", onError: "deny", contextOnly: false }], undefined);

		expect(await stage!.review(ESCALATED, [])).toEqual({ outcome: "pass" });
	});
});
