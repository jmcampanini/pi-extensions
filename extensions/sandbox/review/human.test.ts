import { describe, expect, it } from "vitest";
import { EDIT, ESCALATED, NO_MODEL, PLAIN } from "./fixtures.ts";
import type { Prompter } from "./human.ts";
import { buildStages } from "./stages.ts";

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
	const [stage] = buildStages(
		[{ id: "human", type: "human", onError: "deny", contextOnly: false }],
		prompter,
		NO_MODEL,
	);
	return { stage: stage!, asked };
}

describe("the human stage", () => {
	it("shows the command, each thing asked on its own line, the reason, and what earlier stages left", async () => {
		const { stage, asked } = human({ select: "Approve" });

		const outcome = await stage.review(ESCALATED, [{ stage: "classifier", data: { risk: "low" } }]);

		expect(asked.select).toEqual([
			'Run this command with the sandbox plus all of this?\n  network\n  write ~/.npm\n\nnpm install\n\nReason: needs the registry\nclassifier: {"risk":"low"}',
		]);
		expect(outcome).toEqual({ outcome: "approve", access: ESCALATED.escalation!.access, reason: "approved by user" });
		expect(asked.input).toEqual([]);
	});

	it("puts an earlier stage's opinion or failure in words", async () => {
		const { stage, asked } = human({ select: "Approve" });

		await stage.review(PLAIN, [
			{
				stage: "reviewer",
				data: { outcome: "deny", reason: "The rule forbids this host.", context: { risk_level: "low" } },
			},
			{ stage: "lint", data: { error: "The stage failed: timed out" } },
		]);

		expect(asked.select[0]!.split("\n").slice(3)).toEqual([
			"reviewer would deny: The rule forbids this host.",
			"lint: The stage failed: timed out",
		]);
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

		await stage.review({ ...PLAIN, escalation: { reason: "needs it", access } }, []);

		expect(asked.choices).toEqual([["Approve", "Deny"]]);
	});

	it("shows a file change as its patch, and offers to keep the file open for the session", async () => {
		const { stage, asked } = human({ select: "Approve" });

		const outcome = await stage.review(EDIT, []);

		expect(asked.select).toEqual([
			"Let edit change this file with the sandbox plus write /repo/vendor/retry.js?\n\n*** Update File: /repo/vendor/retry.js\n@@\n-delay: 100\n+delay: 250",
		]);
		expect(asked.choices).toEqual([["Approve", "Approve, and keep the paths for this session", "Deny"]]);
		expect(outcome).toEqual({
			outcome: "approve",
			access: { network: false, write: ["/repo/vendor/retry.js"], read: [] },
			reason: "approved by user",
		});
	});

	it("asks to change a file with no sandbox when that is what the change needs", async () => {
		const { stage, asked } = human({ select: "Approve" });

		const outcome = await stage.review({ ...EDIT, access: "full" }, []);

		expect(asked.select[0]).toMatch(/^Let edit change this file with no sandbox\?\n/);
		expect(asked.choices).toEqual([["Approve", "Deny"]]);
		expect(outcome).toMatchObject({ outcome: "approve", access: "full" });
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
});
