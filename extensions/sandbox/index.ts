import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
	CONFIG_DIR_NAME,
	createBashToolDefinition,
	defineTool,
	type ExtensionAPI,
	type ExtensionContext,
	getAgentDir,
} from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import { type Engine, findEngine } from "./engine/engine.ts";
import { sandboxBlockHint } from "./hint.ts";
import { absolutePath, isInside, type ProtectedPath, resolvePolicy } from "./engine/policy.ts";
import { type Escalation, PIPELINE, review } from "./review/review.ts";
import { run } from "./engine/run.ts";
import { readSandboxSettings, type SandboxSettings, sandboxEnabled, settingsFileProblem } from "./settings.ts";
import { buildStages, type Prompter } from "./review/stages.ts";

/** Custom session entry that records each decision with the context the stages left. */
export const DECISION_ENTRY = "sandbox-decision";

/** Custom session entry that records each time the user switches the sandbox on or off with /sandbox. */
export const SWITCH_ENTRY = "sandbox-switch";

const ON_MACOS = process.platform === "darwin";

const SANDBOX_DESCRIPTION = [
	`Commands run inside a sandbox. Unless the user's settings say otherwise, a sandboxed command has no network access, can write only inside the working directory, the repository's git folder, and ${ON_MACOS ? "/tmp and $TMPDIR" : "/tmp"}, and cannot read some credential folders.`,
	`To run a command the sandbox would block, send \`escalation\` with a \`reason\` and the \`access\` it needs. Ask for specific access where you can: \`network\`, \`write\` paths, and \`read\` paths${ON_MACOS ? "" : ", where every write path must already exist"}. Ask for "full" only when the command cannot work inside a sandbox at all.`,
	"The git folder's `config` and `hooks` and the project's `.pi` folder can be written only with \"full\".",
	...(ON_MACOS
		? [
				'`open`, `pbcopy`, `pbpaste`, and an `osascript` script that controls another app fail in the sandbox and need "full" too. Such a script may fail as a syntax error.',
				'The keychain is closed in the sandbox, so a tool that keeps its login there, such as `gh` or git\'s `osxkeychain` credential helper, is signed out and may call its token invalid or ask for a username: what it can do signed out needs only `network`, and what needs the login needs "full".',
				'Other system services are closed too, and a program that needs one fails in its own words with no sandbox hint. Two of those failures go away with `network`: an `osascript` scripting addition such as `do shell script` fails as a syntax error, and `codesign -v` or `security verify-cert` can fail as untrusted, as a modified signature, or as `No error.` with a failing exit code. A scripting addition that shows something on screen, such as `display notification`, is not among them: with `network` it exits 0 and shows nothing, and it needs "full".',
			]
		: []),
	"A process a sandboxed command leaves running in the background may be stopped when the command returns, so keep work that must finish in the foreground.",
	"An escalation is reviewed before the command runs, sometimes by the user. A denial comes back with the reviewer's reason.",
	"Only the user can switch the sandbox itself, by typing /sandbox off or /sandbox on.",
].join(" ");

const parameters = Type.Object({
	command: Type.String({ description: "Shell command to execute" }),
	timeout: Type.Optional(Type.Number({ description: "Timeout in seconds (optional, no default timeout)" })),
	escalation: Type.Optional(
		Type.Object(
			{
				reason: Type.String({
					description: "Why the command needs more than the default sandbox. The reviewer reads this.",
				}),
				access: Type.Union([
					Type.Literal("full", { description: "Run with no sandbox" }),
					Type.Object(
						{
							network: Type.Optional(Type.Boolean({ description: "Reach the network" })),
							write: Type.Optional(
								Type.Array(Type.String(), {
									description: ON_MACOS ? "Paths to make writable" : "Existing paths to make writable",
								}),
							),
							read: Type.Optional(Type.Array(Type.String(), { description: "Hidden paths to make readable" })),
						},
						{ description: "Stay in the sandbox with these additions" },
					),
				]),
			},
			{ description: "Ask to run this command with more access than the default sandbox" },
		),
	),
});

export default function sandboxExtension(pi: ExtensionAPI) {
	const piBash = createBashToolDefinition(process.cwd());
	let engine: Engine | { problem: string } | undefined;

	// Pi loads its settings files once for each time it loads this extension, so what was wrong with a file then
	// stays wrong until the next /reload, even after the file is fixed on disk.
	let files: { problem: string | undefined } | undefined;
	const settingsFor = (ctx: { cwd: string; isProjectTrusted(): boolean }): SandboxSettings | { problem: string } => {
		files ??= { problem: settingsFileProblem(settingsFiles(ctx)) };
		if (files.problem !== undefined) return { problem: `${files.problem}. Fix the file, then run /reload.` };
		try {
			return readSandboxSettings(pi.getSettings() as Record<string, unknown>);
		} catch (error) {
			const wrong = error instanceof Error ? error.message : String(error);
			return {
				problem: `the sandbox settings are wrong: ${wrong}. Fix the sandbox section of ~/.pi/agent/settings.json or the project's .pi/settings.json, then run /reload.`,
			};
		}
	};

	// The `enabled` setting and /sandbox move this switch. Every call reads it as the call starts, because Pi can
	// still be holding the tool it was given before a switch.
	let on = true;

	const sandboxedBash = defineTool({
		...piBash,
		description: `${piBash.description} ${SANDBOX_DESCRIPTION}`,
		promptGuidelines: [
			...(piBash.promptGuidelines ?? []),
			"Any bash command may be sent without `escalation`: the sandbox blocks only what it must, and the error usually says so. Reading files outside the working directory needs no escalation. An `escalation` is never required before a first try. Sending one up front saves a failed try when the command plainly needs the network or writes outside the working directory and /tmp. Otherwise add it after the sandbox blocked the command.",
		],
		parameters,
		async execute(toolCallId, { command, timeout, escalation }, signal, onUpdate, ctx) {
			const call = { command, ...(timeout === undefined ? {} : { timeout }) };
			if (!on) return bashWithoutSandbox(pi, ctx.cwd).execute(toolCallId, call, signal, onUpdate, ctx);

			const settings = settingsFor(ctx);
			if ("problem" in settings) throw new Error(`Nothing runs, because ${settings.problem}`);
			const where = { cwd: ctx.cwd, home: homedir() };
			const byDefault = resolvePolicy(settings, "sandbox", where);
			engine ??= findEngine(byDefault.write);
			if ("problem" in engine) {
				throw new Error(
					`Nothing runs, because the sandbox cannot start. ${engine.problem} The user can run commands without it with /sandbox off.`,
				);
			}

			const asked = escalation === undefined ? null : resolveEscalation(escalation, where);
			if (asked !== null && asked.access !== "full") {
				const problem = writeGrantProblem(asked.access.write, byDefault.readOnly);
				if (problem !== undefined) throw new Error(problem);
			}

			const dismissedBy = signal === undefined ? {} : { signal };
			const prompter: Prompter | undefined = ctx.hasUI
				? {
						select: (title, options) => ctx.ui.select(title, options, dismissedBy),
						input: (title, placeholder) => ctx.ui.input(title, placeholder, dismissedBy),
					}
				: undefined;
			const request = { id: randomUUID(), toolCallId, command, cwd: ctx.cwd, escalation: asked };
			const decision = await review(request, buildStages(settings.stages, prompter));
			if (signal?.aborted) throw new Error("Command aborted");
			pi.appendEntry(DECISION_ENTRY, decision);
			if (decision.decision === "deny") {
				const nobodyToAsk = decision.decidedBy === PIPELINE && !ctx.hasUI;
				throw new Error(
					`Denied by ${decision.decidedBy}. ${decision.reason}${nobodyToAsk ? " Pi has no screen to ask the user on in this mode, so only a rule can approve an escalation." : ""}`,
				);
			}

			if (decision.access === "full") {
				return bashWithoutSandbox(pi, ctx.cwd).execute(toolCallId, call, signal, onUpdate, ctx);
			}

			const { shellPath, commandPrefix } = shellOptions(pi);
			const policy = resolvePolicy(settings, decision.access, where);
			const sandbox = engine;
			const sandboxed = createBashToolDefinition(ctx.cwd, {
				...(commandPrefix === undefined ? {} : { commandPrefix }),
				operations: {
					exec: async (prefixedCommand, cwd, options) => {
						const launch = sandbox.launch(prefixedCommand, policy, shellPath);
						try {
							return await run(launch, cwd, options);
						} finally {
							launch.cleanUp();
						}
					},
				},
			});
			const result = await sandboxed.execute(toolCallId, call, signal, onUpdate, ctx);

			// The switch may have gone off while the command ran, and then there is no escalation to send.
			const hint = result.isError && on ? sandboxBlockHint(textOf(result.content), policy) : undefined;
			return hint === undefined ? result : { ...result, content: [...result.content, { type: "text", text: hint }] };
		},
	});

	pi.registerTool(sandboxedBash);

	// While the sandbox is off, the model is shown Pi's own tool: no `escalation`, and nothing about a sandbox.
	// Both tools run a call the same way, by the switch.
	const plainBash = defineTool({
		...piBash,
		execute: (toolCallId, params, signal, onUpdate, ctx) =>
			sandboxedBash.execute(toolCallId, params, signal, onUpdate, ctx),
	});

	const switchTo = (next: boolean, ctx: ExtensionContext): void => {
		on = next;
		pi.registerTool(on ? sandboxedBash : plainBash);
		ctx.ui.setStatus("sandbox", on ? undefined : "sandbox off");
	};

	// A host can start one loaded copy of the extension more than once. Only the first start reads the setting,
	// so a later one keeps what the user switched to.
	let started = false;
	pi.on("session_start", (_event, ctx) => {
		const offBySetting = !started && !sandboxEnabled(pi.getSettings() as Record<string, unknown>);
		switchTo(started ? on : !offBySetting, ctx);
		started = true;

		// Asked for here even with no screen to show a problem on, so that the settings files are looked at now.
		const settings = settingsFor(ctx);
		if (!ctx.hasUI) return;
		if ("problem" in settings && on) {
			ctx.ui.notify(`Nothing runs, because ${settings.problem}`, "error");
		} else if ("problem" in settings) {
			ctx.ui.notify(`The sandbox is off. Switched on, it would run nothing, because ${settings.problem}`, "warning");
		} else if (offBySetting) {
			ctx.ui.notify(
				'The sandbox is off, because the settings say "enabled": false. bash commands run with your full access, and nothing is reviewed. /sandbox on switches it on for this session.',
				"warning",
			);
		}
	});

	/** Says whether the sandbox is on, and when it is on with nothing able to run, says that too. */
	const report = (ctx: ExtensionContext, whenFine: string): void => {
		const settings = on ? settingsFor(ctx) : undefined;
		if (settings !== undefined && "problem" in settings) {
			ctx.ui.notify(`The sandbox is on. Nothing runs, because ${settings.problem}`, "error");
		} else if (on && engine !== undefined && "problem" in engine) {
			ctx.ui.notify(`The sandbox is on. Nothing runs, because the sandbox cannot start. ${engine.problem}`, "error");
		} else {
			ctx.ui.notify(whenFine, "info");
		}
	};

	pi.registerCommand("sandbox", {
		description: "Switch the sandbox for bash commands on or off for this session",
		getArgumentCompletions: (prefix) => {
			// A word typed in full is offered no more, or Enter would only accept the offer and a second would send it.
			const words = ["on", "off"].filter((word) => word.startsWith(prefix) && word !== prefix);
			return words.length > 0 ? words.map((word) => ({ value: word, label: word })) : null;
		},
		handler: async (args, ctx) => {
			const word = args.trim();
			const state = on ? "on" : "off";
			if (word === "") {
				report(ctx, `The sandbox is ${state}. /sandbox ${on ? "off" : "on"} switches it.`);
			} else if (word !== "on" && word !== "off") {
				ctx.ui.notify(`/sandbox takes on or off, and the sandbox is ${state} now.`, "warning");
			} else if (word === state) {
				report(ctx, `The sandbox is already ${word}.`);
			} else {
				switchTo(word === "on", ctx);
				pi.appendEntry(SWITCH_ENTRY, { on });
				if (on) report(ctx, "The sandbox is on.");
				else {
					ctx.ui.notify(
						"The sandbox is off. bash commands run with your full access, and nothing is reviewed. /sandbox on switches it back on, and a restart, /reload, /new, or /resume returns it to what the settings say.",
						"warning",
					);
				}
			}
		},
	});
}

/** Pi's own bash tool for this folder, as Pi builds it from the user's settings. */
function bashWithoutSandbox(pi: ExtensionAPI, cwd: string) {
	return createBashToolDefinition(cwd, shellOptions(pi));
}

/** The user's shell and command prefix, as Pi's bash tool takes them. Like Pi, a leading `~` in the shell's path is expanded. */
function shellOptions(pi: ExtensionAPI): { shellPath?: string; commandPrefix?: string } {
	const { shellPath, shellCommandPrefix } = pi.getSettings();
	const fromHome = shellPath === "~" || shellPath?.startsWith("~/");
	return {
		...(shellCommandPrefix === undefined ? {} : { commandPrefix: shellCommandPrefix }),
		...(shellPath === undefined ? {} : { shellPath: fromHome ? join(homedir(), shellPath.slice(1)) : shellPath }),
	};
}

/** The model's escalation as reviewers read it: what the model left out is filled in, and every path is absolute. */
function resolveEscalation(
	escalation: NonNullable<Static<typeof parameters>["escalation"]>,
	where: { cwd: string; home: string },
): Escalation {
	if (escalation.access === "full") return { reason: escalation.reason, access: "full" };

	const absolute = (path: string): string => absolutePath(path, where);
	return {
		reason: escalation.reason,
		access: {
			network: escalation.access.network ?? false,
			write: (escalation.access.write ?? []).map(absolute),
			read: (escalation.access.read ?? []).map(absolute),
		},
	};
}

/** Why a write grant could not do what it asks for, known before anyone is asked to approve it. */
function writeGrantProblem(paths: readonly string[], readOnly: readonly ProtectedPath[]): string | undefined {
	for (const path of paths) {
		if (process.platform === "linux" && !existsSync(path)) {
			return `The write path ${path} does not exist, and the sandbox can open only paths that do. Ask for a folder that exists.`;
		}
		const keptReadOnly = readOnly.some(
			(kept) => isInside(path, kept.path) && !(kept.except !== undefined && isInside(path, kept.except)),
		);
		if (keptReadOnly) {
			return `The write path ${path} stays read-only in the sandbox whatever is granted. Ask for "full" access if the command must write there.`;
		}
	}
	return undefined;
}

/** The settings files Pi loads here. It leaves out the project's file until the user trusts the project. */
function settingsFiles(ctx: { cwd: string; isProjectTrusted(): boolean }): string[] {
	const global = join(getAgentDir(), "settings.json");
	return ctx.isProjectTrusted() ? [global, join(ctx.cwd, CONFIG_DIR_NAME, "settings.json")] : [global];
}

function textOf(content: readonly { type: string; text?: string }[]): string {
	return content.map((part) => part.text ?? "").join("\n");
}
