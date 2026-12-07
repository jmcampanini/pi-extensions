import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { missingPaths, readSandboxSettings, sandboxEnabled, settingsFileProblem } from "./settings.ts";

describe("readSandboxSettings", () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "sandbox-settings-where-")));
	const home = join(root, "home");
	const cwd = join(root, "project");
	const read = (settings: Record<string, unknown>) => readSandboxSettings(settings, { cwd, home });

	const same = (path: string) => ({ spelled: path, path });
	const DEFAULTS = {
		network: false,
		paths: [
			{ path: cwd, mode: "write" },
			{ path: realpathSync("/tmp"), mode: "write" },
			{ path: join(home, ".ssh"), mode: "deny" },
			{ path: join(home, ".aws"), mode: "deny" },
			{ path: join(home, ".gnupg"), mode: "deny" },
			{ path: join(root, "agent/auth.json"), mode: "deny" },
			{ path: join(home, ".config/gh/hosts.yml"), mode: "deny" },
		],
		pins: [
			same(cwd),
			{ spelled: "/tmp", path: realpathSync("/tmp") },
			same(join(home, ".ssh")),
			same(join(home, ".aws")),
			same(join(home, ".gnupg")),
			same(join(root, "agent/auth.json")),
			same(join(home, ".config/gh/hosts.yml")),
		],
		stages: [
			{ id: "sandbox-by-default", type: "sandbox-by-default", onError: "deny", contextOnly: false },
			{ id: "human", type: "human", onError: "deny", contextOnly: false },
		],
	};

	beforeAll(() => {
		vi.stubEnv("PI_CODING_AGENT_DIR", join(root, "agent"));
		mkdirSync(cwd);
		mkdirSync(home);
		mkdirSync(join(root, "elsewhere"));
		symlinkSync(join(root, "elsewhere"), join(cwd, "linked"));
		symlinkSync(join(root, "elsewhere"), join(home, ".cache"));
	});
	afterAll(() => {
		vi.unstubAllEnvs();
		rmSync(root, { recursive: true });
	});

	it("returns the defaults when there is no sandbox section, with Pi's own keys among the hidden paths", () => {
		expect(read({})).toEqual(DEFAULTS);
	});

	it("takes the switch without changing anything else", () => {
		expect(read({ sandbox: { enabled: false } })).toEqual(DEFAULTS);
	});

	it("keeps the default for each field the section leaves out", () => {
		expect(read({ sandbox: { network: true } })).toEqual({ ...DEFAULTS, network: true });
	});

	it("reads a model stage, with AGENTS.md as the one instruction file unless the stage lists its own", () => {
		const stages = (stage: object) =>
			read({ sandbox: { stages: [{ id: "reviewer", type: "model", ...stage }] } }).stages;

		expect(stages({ model: "openai/codex-auto-review" })).toEqual([
			{
				id: "reviewer",
				type: "model",
				onError: "deny",
				contextOnly: false,
				model: { provider: "openai", id: "codex-auto-review" },
				files: ["AGENTS.md"],
				content: [],
			},
		]);
		expect(
			stages({
				model: "openrouter/openai/gpt-6-luna",
				files: [],
				content: ["My remotes are trusted."],
				onError: "pass",
			}),
		).toEqual([
			{
				id: "reviewer",
				type: "model",
				onError: "pass",
				contextOnly: false,
				model: { provider: "openrouter", id: "openai/gpt-6-luna" },
				files: [],
				content: ["My remotes are trusted."],
			},
		]);
	});

	it("adds the paths the user names to the defaults, and lets one change a default however it is spelled", () => {
		const settings = read({
			sandbox: {
				paths: {
					"~/.npm": "write",
					"../shared": "write",
					[join(home, ".ssh")]: "read",
					"/tmp": "read",
					"~/.kube": "deny",
					[join(home, ".kube")]: "deny",
				},
			},
		});

		expect(settings.paths).toEqual([
			{ path: cwd, mode: "write" },
			{ path: realpathSync("/tmp"), mode: "read" },
			{ path: join(home, ".ssh"), mode: "read" },
			{ path: join(home, ".aws"), mode: "deny" },
			{ path: join(home, ".gnupg"), mode: "deny" },
			{ path: join(root, "agent/auth.json"), mode: "deny" },
			{ path: join(home, ".config/gh/hosts.yml"), mode: "deny" },
			{ path: join(home, ".npm"), mode: "write" },
			{ path: join(root, "shared"), mode: "write" },
			{ path: join(home, ".kube"), mode: "deny" },
		]);
	});

	it("takes a folder written with a trailing slash as the folder", () => {
		expect(read({ sandbox: { paths: { "~/.npm/": "write" } } }).paths.at(-1)).toEqual({
			path: join(home, ".npm"),
			mode: "write",
		});
	});

	it("takes a built-in entry that leads through a replaceable link only once the user names the place it leads to", () => {
		const linkedHome = join(root, "linked-home");
		mkdirSync(join(root, "dotfiles/gnupg"), { recursive: true });
		mkdirSync(linkedHome);
		symlinkSync(join(root, "dotfiles/gnupg"), join(linkedHome, ".gnupg"));
		const where = { cwd, home: linkedHome };

		expect(() => readSandboxSettings({}, where)).toThrow(
			`the built-in entry for ~/.gnupg leads through the link ${join(linkedHome, ".gnupg")}, which a command could point somewhere else; add an entry for ${join(root, "dotfiles/gnupg")} to sandbox.paths to say that this is the place it means`,
		);

		const vouched = readSandboxSettings({ sandbox: { paths: { [join(root, "dotfiles/gnupg")]: "deny" } } }, where);
		expect(vouched.paths.filter((rule) => rule.path.includes("gnupg"))).toEqual([
			{ path: join(root, "dotfiles/gnupg"), mode: "deny" },
		]);
	});

	it("asks for a built-in entry's link to be repaired when it points at nothing, since there is no place to name", () => {
		const brokenHome = join(root, "broken-home");
		mkdirSync(brokenHome);
		symlinkSync(join(root, "nowhere"), join(brokenHome, ".aws"));

		expect(() => readSandboxSettings({}, { cwd, home: brokenHome })).toThrow(
			`the built-in entry for ~/.aws leads through the link ${join(brokenHome, ".aws")}, which points at nothing; repair the link or remove it`,
		);

		const chainedHome = join(root, "chained-home");
		mkdirSync(join(root, "real-config/gh"), { recursive: true });
		mkdirSync(chainedHome);
		symlinkSync(join(root, "real-config"), join(chainedHome, ".config"));
		symlinkSync(join(root, "nowhere"), join(root, "real-config/gh/hosts.yml"));

		expect(() => readSandboxSettings({}, { cwd, home: chainedHome })).toThrow(
			`the built-in entry for ~/.config/gh/hosts.yml leads through the link ${join(root, "real-config/gh/hosts.yml")}, which points at nothing; repair the link or remove it`,
		);
	});

	it("reads stages, fills in what a stage or rule leaves out, and makes the paths a rule grants absolute", () => {
		const settings = read({
			sandbox: {
				stages: [
					{
						id: "my-rules",
						type: "rules",
						rules: [
							{ words: ["gh", "pr", "view"], outcome: "approve", access: { network: true } },
							{ words: ["npm", "ci"], outcome: "approve", access: { write: ["~/.npm"], read: ["../tokens"] } },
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

		expect(settings.stages).toEqual([
			{
				id: "my-rules",
				type: "rules",
				onError: "deny",
				contextOnly: false,
				rules: [
					{ words: ["gh", "pr", "view"], outcome: "approve", access: { network: true, write: [], read: [] } },
					{
						words: ["npm", "ci"],
						outcome: "approve",
						access: { network: false, write: [join(home, ".npm")], read: [join(root, "tokens")] },
					},
					{ words: ["git", "push"], outcome: "approve", access: "full" },
					{ words: ["git", "push", "--force"], outcome: "deny", reason: "Use --force-with-lease." },
					{ words: ["rm", "-rf", "/"], outcome: "deny" },
					{ words: ["head"], outcome: "helper" },
				],
			},
			{ id: "sandbox-by-default", type: "sandbox-by-default", onError: "deny", contextOnly: false },
			{ id: "human", type: "human", onError: "pass", contextOnly: true },
		]);
	});

	const stage = (rule: unknown) => ({ sandbox: { stages: [{ id: "r", type: "rules", rules: [rule] }] } });

	it.each([
		["a section that is not an object", { sandbox: "on" }, "sandbox must be an object"],
		["a misspelled setting", { sandbox: { netwrok: true } }, "sandbox.netwrok is not a setting"],
		["a mistyped setting", { sandbox: { network: "yes" } }, "sandbox.network must be true or false"],
		["paths that are not an object", { sandbox: { paths: ["~/.npm"] } }, "sandbox.paths must be an object"],
		[
			"a path that leads through a link a command could replace",
			{ sandbox: { paths: { "~/.cache/pip": "write" } } },
			`sandbox.paths["~/.cache/pip"] leads through the link ${join(home, ".cache")}, which a command could point somewhere else to move this access; name ${join(root, "elsewhere/pip")} instead`,
		],
		[
			"a rule's path that leads through a link a command could replace",
			stage({ words: ["ls"], outcome: "approve", access: { write: ["linked"] } }),
			`sandbox.stages[0].rules[0].access leads through the link ${join(cwd, "linked")}, which a command could point somewhere else`,
		],
		[
			"a path with an access that is none of the three",
			{ sandbox: { paths: { "~/.npm": "rw" } } },
			'sandbox.paths["~/.npm"] must be "write", "read", or "deny", and it is "rw"',
		],
		[
			"one path spelled two ways with different access",
			{ sandbox: { paths: { "~/.npm": "write", [join(home, ".npm")]: "deny" } } },
			`sandbox.paths["~/.npm"] and sandbox.paths["${join(home, ".npm")}"] are both ${join(home, ".npm")}, with different access; keep one`,
		],
		[
			"a switch that is not true or false",
			{ sandbox: { enabled: "false" } },
			"sandbox.enabled must be true or false, written without quotes",
		],
		[
			"an unknown stage type",
			{ sandbox: { stages: [{ id: "a", type: "robot" }] } },
			'sandbox.stages[0].type must be "rules", "sandbox-by-default", "human", or "model"',
		],
		[
			"a model stage that names no model",
			{ sandbox: { stages: [{ id: "a", type: "model" }] } },
			'sandbox.stages[0].model must name the model that reviews, written provider/id, such as "openai/codex-auto-review"',
		],
		[
			"a model named without its provider",
			{ sandbox: { stages: [{ id: "a", type: "model", model: "codex-auto-review" }] } },
			"sandbox.stages[0].model must name the model that reviews, written provider/id",
		],
		[
			"a model on another kind of stage",
			{ sandbox: { stages: [{ id: "a", type: "human", model: "openai/gpt-6-luna" }] } },
			'sandbox.stages[0].model belongs only on a "model" stage',
		],
		[
			"instruction files on another kind of stage",
			{ sandbox: { stages: [{ id: "a", type: "rules", files: ["AGENTS.md"] }] } },
			'sandbox.stages[0].files belongs only on a "model" stage',
		],
		[
			"rules of the user's own that are not a list of strings",
			{ sandbox: { stages: [{ id: "a", type: "model", model: "openai/gpt-6-luna", content: "be careful" }] } },
			"sandbox.stages[0].content must be an array of strings",
		],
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
		expect(() => read(settings)).toThrow(message);
	});
});

describe("missingPaths", () => {
	it("names the paths entries whose path does not exist, as they were spelled", () => {
		const cwd = mkdtempSync(join(tmpdir(), "sandbox-settings-missing-"));
		mkdirSync(join(cwd, "shared"));
		const settings = { sandbox: { paths: { shared: "write", shraed: "write", "~/.kube": "deny", "/": "read" } } };

		try {
			expect(missingPaths(settings, { cwd, home: join(cwd, "home") })).toEqual(["shraed", "~/.kube"]);
			expect(missingPaths({}, { cwd, home: cwd })).toEqual([]);
		} finally {
			rmSync(cwd, { recursive: true });
		}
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
