import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
	CONFIG_DIR_NAME,
	createBashToolDefinition,
	type ExtensionAPI,
	getAgentDir,
} from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import { type Engine, findEngine } from "./engine.ts";
import { sandboxBlockHint } from "./hint.ts";
import { absolutePath, isInside, type ProtectedPath, resolvePolicy } from "./policy.ts";
import { type Escalation, PIPELINE, review } from "./review.ts";
import { run } from "./run.ts";
import { readSandboxSettings, settingsFileProblem } from "./settings.ts";
import { buildStages, type Prompter } from "./stages.ts";

/** Custom session entry that records each decision with the context the stages left. */
export const DECISION_ENTRY = "sandbox-decision";

const ON_MACOS = process.platform === "darwin";

const SANDBOX_DESCRIPTION = [
	`Commands run inside a sandbox. Unless the user's settings say otherwise, a sandboxed command has no network access, can write only inside the working directory, the repository's git folder, and ${ON_MACOS ? "/tmp and $TMPDIR" : "/tmp"}, and cannot read some credential folders.`,
	`To run a command the sandbox would block, send \`escalation\` with a \`reason\` and the \`access\` it needs. Ask for specific access where you can: \`network\`, \`write\` paths, and \`read\` paths${ON_MACOS ? "" : ", where every write path must already exist"}. Ask for "full" only when the command cannot work inside a sandbox at all.`,
	"The git folder's `config` and `hooks` and the project's `.pi` folder can be written only with \"full\".",
	...(ON_MACOS
		? [
				'`open` and `osascript` wait forever in the sandbox, and `pbcopy` and `pbpaste` fail there, so they need "full" too.',
			]
		: []),
	"A process a sandboxed command leaves running in the background may be stopped when the command returns, so keep work that must finish in the foreground.",
	"An escalation is reviewed before the command runs, sometimes by the user. A denial comes back with the reviewer's reason.",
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
	const described = createBashToolDefinition(process.cwd());
	let engine: Engine | { problem: string } | undefined;

	// Pi loads its settings files once for each time it loads this extension, so what was wrong with a file then
	// stays wrong until the next /reload, even after the file is fixed on disk.
	let files: { problem: string | undefined } | undefined;
	const settingsFor = (ctx: { cwd: string; isProjectTrusted(): boolean }) => {
		files ??= { problem: settingsFileProblem(settingsFiles(ctx)) };
		return readSettings(pi, files.problem);
	};

	pi.on("session_start", (_event, ctx) => {
		try {
			settingsFor(ctx);
		} catch (error) {
			if (ctx.hasUI) ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
		}
	});

	pi.registerTool({
		...described,
		description: `${described.description} ${SANDBOX_DESCRIPTION}`,
		promptGuidelines: [
			...(described.promptGuidelines ?? []),
			"Any bash command may be sent without `escalation`: the sandbox blocks only what it must, and the error then says so. Reading files outside the working directory needs no escalation. An `escalation` is never required before a first try. Sending one up front saves a failed try when the command plainly needs the network or writes outside the working directory and /tmp. Otherwise add it after the sandbox blocked the command.",
		],
		parameters,
		async execute(toolCallId, { command, timeout, escalation }, signal, onUpdate, ctx) {
			const settings = settingsFor(ctx);
			const where = { cwd: ctx.cwd, home: homedir() };
			const byDefault = resolvePolicy(settings, "sandbox", where);
			engine ??= findEngine(byDefault.write);
			if ("problem" in engine) throw new Error(`Nothing runs, because the sandbox cannot start. ${engine.problem}`);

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

			const { shellPath, shellCommandPrefix } = pi.getSettings();
			const prefix = shellCommandPrefix === undefined ? {} : { commandPrefix: shellCommandPrefix };
			const call = { command, ...(timeout === undefined ? {} : { timeout }) };
			if (decision.access === "full") {
				const unsandboxed = createBashToolDefinition(ctx.cwd, {
					...prefix,
					...(shellPath === undefined ? {} : { shellPath }),
				});
				return unsandboxed.execute(toolCallId, call, signal, onUpdate, ctx);
			}

			const policy = resolvePolicy(settings, decision.access, where);
			const sandbox = engine;
			const sandboxed = createBashToolDefinition(ctx.cwd, {
				...prefix,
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

			const hint = result.isError ? sandboxBlockHint(textOf(result.content), policy) : undefined;
			return hint === undefined ? result : { ...result, content: [...result.content, { type: "text", text: hint }] };
		},
	});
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

function readSettings(pi: ExtensionAPI, fileProblem: string | undefined) {
	if (fileProblem !== undefined)
		throw new Error(`Nothing runs, because ${fileProblem}. Fix the file, then run /reload.`);
	try {
		return readSandboxSettings(pi.getSettings() as Record<string, unknown>);
	} catch (error) {
		const problem = error instanceof Error ? error.message : String(error);
		throw new Error(
			`Nothing runs, because the sandbox settings are wrong: ${problem}. Fix the sandbox section of ~/.pi/agent/settings.json or the project's .pi/settings.json, then run /reload.`,
			{ cause: error },
		);
	}
}

function textOf(content: readonly { type: string; text?: string }[]): string {
	return content.map((part) => part.text ?? "").join("\n");
}
