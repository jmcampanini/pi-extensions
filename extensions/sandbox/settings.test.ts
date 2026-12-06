import { describe, expect, it } from "vitest";
import { DEFAULT_SANDBOX_SETTINGS, readSandboxSettings } from "./settings.ts";

describe("readSandboxSettings", () => {
	it("returns the defaults when there is no sandbox section", () => {
		expect(readSandboxSettings({})).toEqual({
			network: false,
			write: [".", "/tmp"],
			denyRead: ["~/.ssh", "~/.aws", "~/.gnupg"],
			stages: [
				{ id: "sandbox-by-default", type: "sandbox-by-default", onError: "deny", contextOnly: false },
				{ id: "human", type: "human", onError: "deny", contextOnly: false },
			],
		});
	});

	it("keeps the default for each field the section leaves out", () => {
		expect(readSandboxSettings({ sandbox: { network: true } })).toEqual({ ...DEFAULT_SANDBOX_SETTINGS, network: true });
	});

	it("reads stages and fills in what a stage or rule leaves out", () => {
		const settings = readSandboxSettings({
			sandbox: {
				denyRead: ["~/.ssh"],
				stages: [
					{
						id: "my-rules",
						type: "rules",
						rules: [
							{ words: ["gh", "pr", "view"], outcome: "approve", access: { network: true } },
							{ words: ["git", "push"], outcome: "approve" },
							{ words: ["git", "push", "--force"], outcome: "deny", reason: "Use --force-with-lease." },
							{ words: ["rm", "-rf", "/"], outcome: "deny" },
							{ words: ["head"], outcome: "helper" },
						],
					},
					{ id: "sandbox-by-default", type: "sandbox-by-default" },
					{ id: "human", type: "human", onError: "pass", contextOnly: true },
				],
			},
		});

		expect(settings).toEqual({
			network: false,
			write: [".", "/tmp"],
			denyRead: ["~/.ssh"],
			stages: [
				{
					id: "my-rules",
					type: "rules",
					onError: "deny",
					contextOnly: false,
					rules: [
						{ words: ["gh", "pr", "view"], outcome: "approve", access: { network: true, write: [], read: [] } },
						{ words: ["git", "push"], outcome: "approve", access: "full" },
						{ words: ["git", "push", "--force"], outcome: "deny", reason: "Use --force-with-lease." },
						{ words: ["rm", "-rf", "/"], outcome: "deny" },
						{ words: ["head"], outcome: "helper" },
					],
				},
				{ id: "sandbox-by-default", type: "sandbox-by-default", onError: "deny", contextOnly: false },
				{ id: "human", type: "human", onError: "pass", contextOnly: true },
			],
		});
	});

	const stage = (rule: unknown) => ({ sandbox: { stages: [{ id: "r", type: "rules", rules: [rule] }] } });

	it.each([
		["a section that is not an object", { sandbox: "on" }, "sandbox must be an object"],
		["a misspelled setting", { sandbox: { netwrok: true } }, "sandbox.netwrok is not a setting"],
		["a mistyped setting", { sandbox: { network: "yes" } }, "sandbox.network must be true or false"],
		["an unknown stage type", { sandbox: { stages: [{ id: "a", type: "model" }] } }, "sandbox.stages[0].type must be"],
		["a stage with no id", { sandbox: { stages: [{ type: "human" }] } }, "sandbox.stages[0].id must be"],
		[
			"two stages with one id",
			{
				sandbox: {
					stages: [
						{ id: "a", type: "human" },
						{ id: "a", type: "sandbox-by-default" },
					],
				},
			},
			'two stages with the id "a"',
		],
		[
			"rules on another kind of stage",
			{ sandbox: { stages: [{ id: "a", type: "human", rules: [] }] } },
			"rules belongs only",
		],
		[
			"rules set to null",
			{ sandbox: { stages: [{ id: "a", type: "rules", rules: null }] } },
			"sandbox.stages[0].rules must be an array",
		],
		[
			"onError set to null",
			{ sandbox: { stages: [{ id: "a", type: "human", onError: null }] } },
			"sandbox.stages[0].onError must be",
		],
		["an empty list of stages", { sandbox: { stages: [] } }, "sandbox.stages is empty"],
		[
			"a rule with an unknown outcome and an access",
			stage({ words: ["ls"], outcome: "allow", access: "full" }),
			"rules[0].outcome must be",
		],
		["a rule with no words", stage({ words: [], outcome: "deny" }), "rules[0].words must be"],
		["a rule with words as a string", stage({ words: "git push", outcome: "deny" }), "rules[0].words must be"],
		["a rule with an unknown outcome", stage({ words: ["ls"], outcome: "allow" }), "rules[0].outcome must be"],
		[
			"a rule with a misspelled key",
			stage({ words: ["ls"], outcome: "approve", acess: "sandbox" }),
			"rules[0].acess is not a setting",
		],
		[
			"an access with a misspelled key",
			stage({ words: ["ls"], outcome: "approve", access: { netwrok: true } }),
			"rules[0].access must be",
		],
		[
			"access on a deny rule",
			stage({ words: ["ls"], outcome: "deny", access: "full" }),
			"rules[0].access belongs only",
		],
		[
			"a reason on an approve rule",
			stage({ words: ["ls"], outcome: "approve", reason: "ok" }),
			"rules[0].reason belongs only",
		],
	])("rejects %s", (_name, settings, message) => {
		expect(() => readSandboxSettings(settings)).toThrow(message);
	});
});
