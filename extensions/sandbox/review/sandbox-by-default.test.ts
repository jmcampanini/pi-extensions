import { describe, expect, it } from "vitest";
import { ESCALATED, NO_MODEL, PLAIN } from "./fixtures.ts";
import { DEFAULT_STAGES } from "../settings.ts";
import { buildStages } from "./stages.ts";

describe("the sandbox-by-default stage", () => {
	const [stage] = buildStages(DEFAULT_STAGES, undefined, NO_MODEL);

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
