import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_SANDBOX_SETTINGS, readSandboxSettings, sandboxEnabled, settingsFileProblem } from "./settings.ts";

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

	it("takes the switch without changing anything else", () => {
		expect(readSandboxSettings({ sandbox: { enabled: false } })).toEqual(DEFAULT_SANDBOX_SETTINGS);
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
		[
			"a switch that is not true or false",
			{ sandbox: { enabled: "false" } },
			"sandbox.enabled must be true or false, written without quotes",
		],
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

describe("sandboxEnabled", () => {
	it("is off only when enabled is false", () => {
		expect(sandboxEnabled({ sandbox: { enabled: false } })).toBe(false);
	});

	it.each([
		["no sandbox section", {}],
		["no enabled key", { sandbox: {} }],
		["enabled true", { sandbox: { enabled: true } }],
		["a misspelled key", { sandbox: { enabeld: false } }],
		["a value of another kind", { sandbox: { enabled: "false" } }],
		["a section that is not an object", { sandbox: false }],
	])("is on with %s", (_name, settings) => {
		expect(sandboxEnabled(settings)).toBe(true);
	});
});

describe("settingsFileProblem", () => {
	const dirs: string[] = [];
	afterEach(() => {
		for (const dir of dirs.splice(0)) {
			chmodSync(dir, 0o755);
			rmSync(dir, { recursive: true, force: true });
		}
	});

	function fileHolding(text: string | undefined): string {
		const dir = mkdtempSync(join(tmpdir(), "sandbox-settings-"));
		dirs.push(dir);
		const file = join(dir, "settings.json");
		if (text !== undefined) writeFileSync(file, text);
		return file;
	}

	it("finds nothing wrong with files Pi loads: missing, empty, an object, an object after a byte order mark", () => {
		const files = [fileHolding(undefined), fileHolding(""), fileHolding('{ "sandbox": {} }'), fileHolding("\uFEFF{}")];

		expect(settingsFileProblem(files)).toBeUndefined();
	});

	it("reads a file linked to /dev/null as empty, as Pi does", () => {
		const file = fileHolding(undefined);
		symlinkSync("/dev/null", file);

		expect(settingsFileProblem([file])).toBeUndefined();
	});

	it("names a file whose lock Pi cannot make because a file has the lock's name", () => {
		const file = fileHolding("{}");
		writeFileSync(`${file}.lock`, "");

		expect(settingsFileProblem([file])).toBe(
			`Pi cannot load ${file}, so it uses nothing in it (${file}.lock is in the way of Pi's lock)`,
		);
	});

	it("names a file that is not JSON", () => {
		const file = fileHolding('{ "sandbox": { "stages": [], } }');

		expect(settingsFileProblem([fileHolding("{}"), file])).toContain(
			`Pi cannot load ${file}, so it uses nothing in it (`,
		);
	});

	it("names a file that holds JSON other than an object", () => {
		const file = fileHolding("null");

		expect(settingsFileProblem([file])).toBe(
			`Pi cannot load ${file}, so it uses nothing in it (it does not hold a JSON object)`,
		);
	});

	it.skipIf(process.getuid?.() === 0)("names a file in a folder Pi cannot put its lock in", () => {
		const file = fileHolding("{}");
		chmodSync(join(file, ".."), 0o555);

		expect(settingsFileProblem([file])).toContain(`Pi cannot load ${file}, so it uses nothing in it (EACCES`);
	});

	it("names a pipe where the file should be, without waiting on it", () => {
		const file = fileHolding(undefined);
		execFileSync("mkfifo", [file]);

		expect(settingsFileProblem([file])).toBe(
			`Pi cannot load ${file}, so it uses nothing in it (it is not a regular file)`,
		);
	});

	it("names a folder where the file should be", () => {
		const file = fileHolding(undefined);
		mkdirSync(file);

		expect(settingsFileProblem([file])).toContain(`Pi cannot load ${file}, so it uses nothing in it (`);
	});
});
