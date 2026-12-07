import { describe, expect, it } from "vitest";
import type { ReviewRequest } from "./review.ts";
import { DEFAULT_STAGES } from "../settings.ts";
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
	escalation: {
		reason: "needs the registry",
		access: { network: true, write: ["~/.npm"], read: [] },
		alreadyOpen: false,
	},
};

function human(answers: { select?: string; input?: string }) {
	const asked: { select: string[]; choices: string[][]; input: string[] } = { select: [], choices: [], input: [] };
	const prompter: Prompter = {
		select: async (title, options) => {
			asked.select.push(title);
			asked.choices.push(options);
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
	const [stage] = buildStages(DEFAULT_STAGES, undefined);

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
	it("asks about one thing on one line", async () => {
		const { stage, asked } = human({ select: "Approve" });

		await stage.review(
			{
				...PLAIN,
				escalation: {
					reason: "cache",
					access: { network: false, write: ["~/.npm"], read: [] },
					alreadyOpen: false,
				},
			},
			[],
		);

		expect(asked.select).toEqual([
			"Run this command with the sandbox plus write ~/.npm?\n\nnpm install\n\nReason: cache",
		]);
	});

	it("shows the command, each thing asked on its own line, the reason, and what earlier stages left", async () => {
		const { stage, asked } = human({ select: "Approve" });

		const outcome = await stage.review(ESCALATED, [{ stage: "classifier", data: { risk: "low" } }]);

		expect(asked.select).toEqual([
			'Run this command with the sandbox plus all of this?\n  network\n  write ~/.npm\n\nnpm install\n\nReason: needs the registry\nclassifier: {"risk":"low"}',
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

		await stage.review(
			{ ...PLAIN, command, escalation: { reason: "r".repeat(400), access: "full", alreadyOpen: false } },
			[],
		);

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

	it("offers to keep the paths for the session when the escalation names any, and says so when the user takes it", async () => {
		const { stage, asked } = human({ select: "Approve, and keep the paths for this session" });

		const outcome = await stage.review(ESCALATED, []);

		expect(asked.choices).toEqual([["Approve", "Approve, and keep the paths for this session", "Deny"]]);
		expect(outcome).toEqual({
			outcome: "approve",
			access: ESCALATED.escalation!.access,
			reason: "approved by user for the session",
			keepPaths: true,
		});
	});

	it.each([
		["no sandbox", "full" as const],
		["the network alone", { network: true, write: [], read: [] }],
	])("offers only to approve or deny an escalation for %s", async (_name, access) => {
		const { stage, asked } = human({ select: "Approve" });

		await stage.review({ ...PLAIN, escalation: { reason: "needs it", access, alreadyOpen: false } }, []);

		expect(asked.choices).toEqual([["Approve", "Deny"]]);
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

	it("approves an escalation for what the sandbox already gives without asking, with or without a screen", async () => {
		const redundant = { ...ESCALATED, escalation: { ...ESCALATED.escalation!, alreadyOpen: true } };
		const approved = {
			outcome: "approve",
			access: "sandbox",
			reason: "the sandbox already gives what was asked",
		};
		const { stage, asked } = human({ select: "Deny" });
		const [headless] = buildStages([{ id: "human", type: "human", onError: "deny", contextOnly: false }], undefined);

		expect(await stage.review(redundant, [])).toEqual(approved);
		expect(asked.select).toEqual([]);
		expect(await headless!.review(redundant, [])).toEqual(approved);
	});

	it("passes when there is no screen to ask on", async () => {
		const [stage] = buildStages([{ id: "human", type: "human", onError: "deny", contextOnly: false }], undefined);

		expect(await stage!.review(ESCALATED, [])).toEqual({ outcome: "pass" });
	});
});
