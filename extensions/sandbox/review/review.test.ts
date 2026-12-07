import { describe, expect, it } from "vitest";
import { type ReviewContext, type ReviewRequest, review, type Stage, type StageOutcome } from "./review.ts";

const REQUEST: ReviewRequest = {
	id: "req-1",
	toolCallId: "call-1",
	command: "git push",
	cwd: "/repo",
	escalation: null,
};

function stage(
	id: string,
	answer: StageOutcome | (() => StageOutcome),
	options: Partial<Stage> = {},
): Stage & { saw: ReviewContext[] } {
	const saw: ReviewContext[] = [];
	return {
		id,
		onError: "deny",
		contextOnly: false,
		review: (_request, context) => {
			saw.push([...context]);
			return typeof answer === "function" ? answer() : answer;
		},
		saw,
		...options,
	};
}

const fails = (): StageOutcome => {
	throw new Error("model timed out");
};

describe("review", () => {
	it("stops at the first stage that decides", async () => {
		const later = stage("human", { outcome: "deny", reason: "no" });

		const decision = await review(REQUEST, [
			stage("rules", { outcome: "pass" }),
			stage("default", { outcome: "approve", access: "sandbox", reason: "no escalation asked" }),
			later,
		]);

		expect(decision).toEqual({
			requestId: "req-1",
			decision: "approve",
			access: "sandbox",
			decidedBy: "default",
			reason: "no escalation asked",
			context: [],
		});
		expect(later.saw).toEqual([]);
	});

	it("hands each stage what earlier stages left, in order", async () => {
		const human = stage("human", { outcome: "deny", reason: "too risky" });

		const decision = await review(REQUEST, [
			stage("classifier", { outcome: "pass", context: { risk: "critical" } }),
			stage("quiet", { outcome: "pass" }),
			stage("model", { outcome: "pass", context: { risk: "medium" } }),
			human,
		]);

		const context = [
			{ stage: "classifier", data: { risk: "critical" } },
			{ stage: "model", data: { risk: "medium" } },
		];
		expect(human.saw).toEqual([context]);
		expect(decision).toEqual({
			requestId: "req-1",
			decision: "deny",
			decidedBy: "human",
			reason: "too risky",
			context,
		});
	});

	it("saves what the deciding stage left next to what earlier stages left", async () => {
		const verdict = { risk_level: "low" };
		const stages = (decides: StageOutcome) => [
			stage("lint", { outcome: "pass", context: "clean" }),
			stage("model", decides),
		];

		const approved = await review(
			REQUEST,
			stages({ outcome: "approve", access: "full", reason: "fine", context: verdict }),
		);
		const denied = await review(REQUEST, stages({ outcome: "deny", reason: "risky", context: verdict }));

		const context = [
			{ stage: "lint", data: "clean" },
			{ stage: "model", data: verdict },
		];
		expect(approved).toEqual({
			requestId: "req-1",
			decision: "approve",
			access: "full",
			decidedBy: "model",
			reason: "fine",
			context,
		});
		expect(denied).toEqual({ requestId: "req-1", decision: "deny", decidedBy: "model", reason: "risky", context });
	});

	it("denies when no stage decides", async () => {
		expect(await review(REQUEST, [stage("rules", { outcome: "pass" })])).toEqual({
			requestId: "req-1",
			decision: "deny",
			decidedBy: "pipeline",
			reason: "No stage decided.",
			context: [],
		});
	});

	it("records a context-only stage's verdict and keeps going", async () => {
		const decision = await review(REQUEST, [
			stage("model", { outcome: "deny", reason: "looks risky" }, { contextOnly: true }),
			stage("human", { outcome: "approve", access: "full", reason: "approved by user" }),
		]);

		expect(decision).toMatchObject({
			decision: "approve",
			decidedBy: "human",
			context: [{ stage: "model", data: { outcome: "deny", reason: "looks risky" } }],
		});
	});

	it("denies when a stage fails", async () => {
		expect(
			await review(REQUEST, [
				stage("model", fails),
				stage("human", { outcome: "approve", access: "full", reason: "ok" }),
			]),
		).toEqual({
			requestId: "req-1",
			decision: "deny",
			decidedBy: "model",
			reason: "The stage failed: model timed out",
			context: [],
			failed: true,
		});
	});

	it("names the stages that failed when nobody decided after them", async () => {
		expect(
			await review(REQUEST, [stage("model", fails, { onError: "pass" }), stage("human", { outcome: "pass" })]),
		).toEqual({
			requestId: "req-1",
			decision: "deny",
			decidedBy: "pipeline",
			reason: "No stage decided. The model stage failed: model timed out.",
			context: [{ stage: "model", data: { error: "The stage failed: model timed out" } }],
			failed: true,
		});
	});

	it("records the failure of a context-only stage and keeps going", async () => {
		const decision = await review(REQUEST, [
			stage("model", fails, { contextOnly: true }),
			stage("human", { outcome: "approve", access: "full", reason: "ok" }),
		]);

		expect(decision).toMatchObject({
			decision: "approve",
			decidedBy: "human",
			context: [{ stage: "model", data: { outcome: "deny", reason: "The stage failed: model timed out" } }],
		});
	});

	it("moves past a failed stage that is set to pass, leaving the error in context", async () => {
		const decision = await review(REQUEST, [
			stage("model", fails, { onError: "pass" }),
			stage("human", { outcome: "approve", access: "full", reason: "ok" }),
		]);

		expect(decision).toMatchObject({
			decision: "approve",
			decidedBy: "human",
			context: [{ stage: "model", data: { error: "The stage failed: model timed out" } }],
		});
	});
});
