import { describe, expect, it } from "vitest";
import type { ReviewRequest } from "./review.ts";
import { DEFAULT_SANDBOX_SETTINGS } from "../settings.ts";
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

	it("shows what the first five stages left and says how many more left something", async () => {
		const { stage, asked } = human({ select: "Approve" });
		const context = Array.from({ length: 7 }, (_, index) => ({ stage: `stage-${index + 1}`, data: index + 1 }));

		await stage.review(PLAIN, context);

		expect(asked.select[0]!.split("\n").slice(3)).toEqual([
			"stage-1: 1",
			"stage-2: 2",
			"stage-3: 3",
			"stage-4: 4",
			"stage-5: 5",
			"… 2 more notes from earlier stages not shown here",
		]);
	});

	it("cuts a long command and reason so the question stays on screen, and says how much is hidden", async () => {
		const { stage, asked } = human({ select: "Approve" });
		const command = Array.from({ length: 40 }, (_, line) => `echo line-${line + 1}`).join("\n");

		await stage.review({ ...PLAIN, command, escalation: { reason: "r".repeat(400), access: "full" } }, []);

		expect(asked.select[0]!.split("\n")).toEqual([
			"Run this command with no sandbox?",
			"",
			...Array.from({ length: 10 }, (_, line) => `echo line-${line + 1}`),
			"… 30 more lines not shown here",
			"",
			`Reason: ${"r".repeat(300)}`,
			"… 100 more characters not shown here",
		]);
	});

	it("denies with the note the user types", async () => {
		const { stage } = human({ select: "Deny", input: "  Use the lockfile versions.  " });

		expect(await stage.review(ESCALATED, [])).toEqual({ outcome: "deny", reason: "Use the lockfile versions." });
	});

	it("denies without a note when the user leaves the note empty or dismisses it", async () => {
		expect(await human({ select: "Deny", input: "" }).stage.review(ESCALATED, [])).toEqual({
			outcome: "deny",
			reason: "The user denied the request without a note.",
		});
		expect(await human({ select: "Deny" }).stage.review(ESCALATED, [])).toEqual({
			outcome: "deny",
			reason: "The user denied the request without a note.",
		});
	});

	it("denies without asking for a note when the user dismisses the question", async () => {
		const { stage, asked } = human({});

		expect(await stage.review(ESCALATED, [])).toEqual({ outcome: "deny", reason: "The user dismissed the question." });
		expect(asked.input).toEqual([]);
	});

	it("passes when there is no screen to ask on", async () => {
		const [stage] = buildStages([{ id: "human", type: "human", onError: "deny", contextOnly: false }], undefined);

		expect(await stage!.review(ESCALATED, [])).toEqual({ outcome: "pass" });
	});
});
