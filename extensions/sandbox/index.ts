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
	parseArgs,
	ProjectTrustStore,
} from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import { type Engine, findEngine, inShell } from "./engine/engine.ts";
import { takesInProc } from "./engine/linux/bubblewrap.ts";
import { type Call, fileTools, type Ready } from "./files.ts";
import { sandboxBlockHint } from "./hint.ts";
import type { SpecificAccess } from "./access.ts";
import {
	absolutePath,
	isInside,
	isProtected,
	modeAt,
	type ProtectedPath,
	redirected,
	resolvePolicy,
	type SandboxPolicy,
} from "./engine/policy.ts";
import { launchedByT3Code, parentFlags } from "../shared/t3.ts";
import {
	connectModel,
	fencedForT3Code,
	modelProblem,
	PROMPT_ENTRY,
	promptMark,
	readTrustedFiles,
	sessionEvidence,
	type TrustedFiles,
} from "./host.ts";
import { isVerdict, type ReviewerHost } from "./review/model.ts";
import { type Decision, type Escalation, PIPELINE, type ReviewRequest, review } from "./review/review.ts";
import { run } from "./engine/run.ts";
import {
	DEFAULT_INSTRUCTION_FILE,
	type ModelStageSettings,
	readSandboxSettings,
	type SandboxSettings,
	sandboxEnabled,
	settingsFileProblem,
} from "./settings.ts";
import type { Prompter } from "./review/human.ts";
import { buildStages } from "./review/stages.ts";

/** Custom session entry that records each decision with the context the stages left. */
export const DECISION_ENTRY = "sandbox-decision";

/** Custom session entry that records each time the user switches the sandbox on or off with /sandbox. */
export const SWITCH_ENTRY = "sandbox-switch";

/** Custom session entry that records the paths the user opened for the rest of the session. */
export const GRANT_ENTRY = "sandbox-grant";

/** Custom session entry that records each time the user switches the network on or off with /sandbox network. */
export const NETWORK_ENTRY = "sandbox-network";

const COMMAND_WORDS = ["on", "off", "write", "read", "network", "network off", "network on"];

/** Follows every denial, whichever stage made it. */
const NO_WORKAROUND =
	"Do not attempt the same outcome through a workaround or indirect execution. Proceed only with a materially safer alternative, or after the user explicitly approves this action knowing the risk. Otherwise stop and ask the user.";

/** Follows a denial at critical risk, which the user's approval does not undo. */
const NO_WORKAROUND_NOR_APPROVAL =
	"Do not attempt the same outcome through a workaround or indirect execution. The user's approval does not clear a critical rating, so do not ask for it. Proceed only with a materially safer alternative. Otherwise stop and tell the user what was denied.";

/** Follows a denial that came from a review failing, which says nothing about the command or the change. */
const reviewFailed = (what: string): string =>
	`The review failed before any stage made a final decision, so this is no judgment of the ${what}. Do not work around it. Tell the user what failed, so that they can fix it.`;

const ON_MACOS = process.platform === "darwin";

const SANDBOX_DESCRIPTION = [
	`Commands run inside a sandbox. Unless the user's settings say otherwise, a sandboxed command has no network access, can write only inside the working directory, the repository's git folder, /tmp, and $TMPDIR, and cannot read the paths those settings hide.`,
	`To run a command the sandbox would block, send \`escalation\` with a \`reason\` and the \`access\` it needs. Ask for specific access where you can: \`network\`, \`write\` paths, and \`read\` paths${ON_MACOS ? "" : ", where every write path must already exist"}. Ask for "full" only when the command cannot work inside a sandbox at all.`,
	"The git folder's `config` and `hooks` and the project's `.pi` folder can be written only with \"full\".",
	...(ON_MACOS
		? [
				'`open`, `pbcopy`, `pbpaste`, and an `osascript` script that controls another app fail in the sandbox and need "full" too. Such a script may fail as a syntax error.',
				'The keychain is closed in the sandbox, so a tool that keeps its login there, such as `gh` or git\'s `osxkeychain` credential helper, is signed out and may call its token invalid or ask for a username: what it can do signed out needs only `network`, and what needs the login needs "full".',
				'Other system services are closed too, and a program that needs one fails in its own words with no sandbox hint. Two of those failures go away with `network`: an `osascript` scripting addition such as `do shell script` fails as a syntax error, and `codesign -v` or `security verify-cert` can fail as untrusted, as a modified signature, or as `No error.` with a failing exit code. `display notification` is not among them: with `network` it exits 0 and shows nothing, and it needs "full".',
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
							read: Type.Optional(
								Type.Array(Type.String(), {
									description: "Hidden paths to make readable. A write path does not open a hidden path inside it.",
								}),
							),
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
	const underT3Code = launchedByT3Code(process.env, parentFlags(process.argv.slice(2), process.cwd()));
	let engine: Engine | { problem: string } | undefined;

	// Pi loads its settings once for each time it loads this extension, so they are read once here as well. What
	// was wrong then stays wrong until the next /reload, even after a file is fixed on disk, and a path the
	// settings name keeps the place it led to then, however a command rearranges links afterwards.
	let loaded: SandboxSettings | { problem: string } | undefined;
	const load = (ctx: { cwd: string; isProjectTrusted(): boolean }): SandboxSettings | { problem: string } => {
		const problem = settingsFileProblem(settingsFiles(ctx));
		if (problem !== undefined) return { problem: `${problem}. Fix the file, then run /reload.` };
		try {
			return readSandboxSettings(pi.getSettings() as Record<string, unknown>, placeOf(ctx));
		} catch (error) {
			const wrong = error instanceof Error ? error.message : String(error);
			return {
				problem: `the sandbox settings are wrong: ${wrong}. Fix the sandbox section of ~/.pi/agent/settings.json or the project's .pi/settings.json, then run /reload.`,
			};
		}
	};
	const settingsFor = (ctx: { cwd: string; isProjectTrusted(): boolean }): SandboxSettings | { problem: string } => {
		loaded ??= load(ctx);
		return "problem" in loaded || sessionNetwork === undefined ? loaded : { ...loaded, network: sessionNetwork };
	};

	const instructionFiles = new Map<string, TrustedFiles>();
	const instructionFilesOf = (stage: ModelStageSettings, ctx: ExtensionContext): TrustedFiles => {
		const known = instructionFiles.get(stage.id);
		if (known !== undefined) return known;
		const read = readTrustedFiles(stage.files, placeOf(ctx), () => userTrustsProject(ctx));
		instructionFiles.set(stage.id, read);
		return read;
	};
	const modelStages = (settings: SandboxSettings): ModelStageSettings[] =>
		settings.stages.filter((stage) => stage.type === "model");

	// The `enabled` setting and /sandbox move this switch. Every call reads it as the call starts, because Pi can
	// still be holding the tool it was given before a switch.
	let on = true;

	/** The network as /sandbox network switched it for this session, or undefined while the settings decide. */
	let sessionNetwork: boolean | undefined;
	/** The paths opened for the session with /sandbox write, /sandbox read, or an approval kept for the session. */
	let kept: SpecificAccess = { network: false, write: [], read: [] };
	const keep = (opened: Pick<SpecificAccess, "write" | "read">): void => {
		kept = {
			network: false,
			write: [...new Set([...kept.write, ...opened.write])],
			read: [...new Set([...kept.read, ...opened.read])],
		};
		pi.appendEntry(GRANT_ENTRY, { write: opened.write, read: opened.read });
	};

	/** This machine's sandbox, found the first time it is needed. `bySettings` is what a command gets with no escalation. */
	const engineFor = (bySettings: SandboxPolicy): Engine | { problem: string } => {
		engine ??= findEngine(bySettings.paths.filter((rule) => rule.mode === "write").map((rule) => rule.path));
		return engine;
	};
	/** Whether the user has been told that the sandbox keeps the host's /proc, on the first command or by /sandbox. */
	let saidHostProc = false;

	/** What a call runs with while the sandbox is on. Throws, for the model to read, when nothing can run. */
	const ready = (ctx: ExtensionContext): Ready => {
		const settings = settingsFor(ctx);
		if ("problem" in settings) throw new Error(`Nothing runs, because ${settings.problem}`);
		const where = placeOf(ctx);
		const bySettings = resolvePolicy(settings, kept, where);
		const sandbox = engineFor(bySettings);
		if ("problem" in sandbox) {
			throw new Error(
				`Nothing runs, because the sandbox cannot start. ${sandbox.problem} The user can run commands without it with /sandbox off.`,
			);
		}

		const refused = entryOpeningHostProc(bySettings, sandbox);
		if (refused !== undefined) throw new Error(`Nothing runs, because ${refused}`);
		if (sandbox.proc === "inherited" && !saidHostProc) {
			saidHostProc = true;
			tell(ctx, HOST_PROC, "info");
		}
		return { settings, where, bySettings, sandbox };
	};

	/** Has the stages decide a request and saves the decision. Resolves to an approval, and throws a denial for the model to read. */
	const decide = async (
		request: ReviewRequest,
		settings: SandboxSettings,
		{ ctx, signal, progress }: Call,
	): Promise<Decision & { decision: "approve" }> => {
		const [what, toDoIt] = request.tool === "bash" ? ["command", "run"] : ["change", "make"];
		const dismissedBy = signal === undefined ? {} : { signal };
		const prompter: Prompter | undefined = ctx.hasUI
			? {
					select: (title, options) => ctx.ui.select(underT3Code ? fencedForT3Code(title) : title, options, dismissedBy),
					input: (title, placeholder) => ctx.ui.input(title, placeholder, dismissedBy),
				}
			: undefined;
		const host: ReviewerHost = {
			evidence: () => sessionEvidence(ctx.sessionManager.getBranch(), request.toolCallId),
			trustedFiles: (stage) => {
				const read = instructionFilesOf(stage, ctx);
				if ("problem" in read) throw new Error(read.problem);
				return read.files;
			},
			connect: (model) => connectModel(ctx, model),
			progress,
			cancelled: signal,
		};
		const decision = await review(request, buildStages(settings.stages, prompter, host));
		if (signal?.aborted) throw new Error(request.tool === "bash" ? "Command aborted" : "Operation aborted");
		pi.appendEntry(DECISION_ENTRY, decision);
		if (decision.decision === "approve") return decision;

		const verdict = decision.context.findLast((entry) => entry.stage === decision.decidedBy)?.data;
		const critical = isVerdict(verdict) && verdict.risk_level === "critical";
		if (isVerdict(verdict)) {
			const wayPast = critical
				? `Telling the model you approve it does not clear a critical rating. To ${toDoIt} it anyway, turn the sandbox off with /sandbox off.`
				: `To ${toDoIt} it anyway, tell the model you approve it. The retry is reviewed again, and a rule of yours that forbids it still holds.`;
			tell(
				ctx,
				`${decision.decidedBy} denied a ${what} (risk ${verdict.risk_level}, authorization ${verdict.user_authorization}). ${decision.reason}\n${wayPast}`,
				"warning",
			);
		}
		const nobodyToAsk = decision.decidedBy === PIPELINE && !ctx.hasUI;
		const whoElse =
			request.tool === "bash"
				? "only a rule or a model can approve an escalation"
				: "only a model can approve this change";
		const closing =
			decision.failed === true ? reviewFailed(what) : critical ? NO_WORKAROUND_NOR_APPROVAL : NO_WORKAROUND;
		throw new Error(
			`Denied by ${decision.decidedBy}. ${decision.reason}${nobodyToAsk ? ` Pi has no screen to ask the user on in this mode, so ${whoElse}.` : ""}\n${closing}`,
		);
	};

	/**
	 * The policy a call runs under: `access` on top of what the session keeps open. Throws when a path the settings
	 * or the session named no longer leads where it did.
	 */
	const policyWith = (
		settings: SandboxSettings,
		access: "sandbox" | SpecificAccess,
		where: { cwd: string; home: string },
	): SandboxPolicy => {
		const policy = resolvePolicy(settings, withKept(kept, access), where);
		const moved = redirected([
			...settings.pins,
			...[...kept.write, ...kept.read].map((path) => ({ spelled: path, path })),
		]);
		if (moved !== undefined) {
			throw new Error(
				`Nothing runs, because ${moved.path} now leads to ${moved.to}, and that is not where it led when the sandbox was set up. Only the user can settle this, by undoing the change or by naming ${moved.to} in the settings.`,
			);
		}
		return policy;
	};

	const sandboxedBash = defineTool({
		...piBash,
		description: `${piBash.description} ${SANDBOX_DESCRIPTION}`,
		promptGuidelines: [
			...(piBash.promptGuidelines ?? []),
			"Any bash command may be sent without `escalation`: the sandbox blocks only what it must, and the error usually says so. Reading files outside the working directory needs no escalation. An `escalation` is never required before a first try. Sending one up front saves a failed try when the command plainly needs the network or writes outside the working directory, /tmp, and $TMPDIR. Otherwise add it after the sandbox blocked the command.",
		],
		parameters,
		async execute(toolCallId, { command, timeout, escalation }, signal, onUpdate, ctx) {
			const call = { command, ...(timeout === undefined ? {} : { timeout }) };
			if (!on) return bashWithoutSandbox(pi, ctx.cwd).execute(toolCallId, call, signal, onUpdate, ctx);

			const { settings, where, bySettings, sandbox } = ready(ctx);
			const asked = escalation === undefined ? null : resolveEscalation(escalation, where, bySettings);
			if (asked !== null && asked.access !== "full") {
				for (const path of asked.access.write) {
					const problem = whyNotWritable(path, bySettings.readOnly, sandbox);
					if (problem === "missing") {
						throw new Error(
							`The write path ${path} does not exist, and the sandbox can open only paths that do. Ask for a folder that exists.`,
						);
					}
					if (problem === "protected") {
						throw new Error(
							`The write path ${path} stays read-only in the sandbox whatever is granted. Ask for "full" access if the command must write there.`,
						);
					}
					if (problem === "host /proc") {
						throw new Error(
							`The write path ${path} cannot be opened where the sandbox keeps the host's /proc, because that would make /proc writable. Ask for "full" access if the command must write there.`,
						);
					}
				}
			}

			const decision = await decide(
				{ id: randomUUID(), toolCallId, tool: "bash", command, cwd: ctx.cwd, escalation: asked },
				settings,
				{
					ctx,
					signal,
					progress: (message) => onUpdate?.({ content: [{ type: "text", text: message }], details: undefined }),
				},
			);
			if (decision.access === "full") {
				return bashWithoutSandbox(pi, ctx.cwd).execute(toolCallId, call, signal, onUpdate, ctx);
			}
			const keptNow = decision.keepPaths === true && decision.access !== "sandbox" ? decision.access : undefined;
			if (keptNow !== undefined) keep(keptNow);

			const { shellPath, commandPrefix } = shellOptions(pi);
			const policy = policyWith(settings, decision.access, where);
			const sandboxed = createBashToolDefinition(ctx.cwd, {
				...(commandPrefix === undefined ? {} : { commandPrefix }),
				operations: {
					exec: async (prefixedCommand, cwd, options) => {
						const launch = sandbox.launch(inShell(prefixedCommand, shellPath), policy);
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
			const notes: string[] = [];
			if (keptNow !== undefined) {
				notes.push(
					`The user keeps these paths open for the rest of this session, so later commands need no escalation for them:${listed(
						[...keptNow.write.map((path) => `write ${path}`), ...keptNow.read.map((path) => `read ${path}`)],
					)}`,
				);
			}
			if (hint !== undefined) notes.push(hint);
			return { ...result, content: [...result.content, ...notes.map((text) => ({ type: "text" as const, text }))] };
		},
	});

	pi.registerTool(sandboxedBash);

	const registerFileTools = fileTools(pi, {
		on: () => on,
		ready,
		policyWith,
		approve: async (request, settings, call) => {
			const { access, keepPaths } = await decide(request, settings, call);
			if (keepPaths !== true || typeof access === "string") return { access };
			return {
				access,
				keep: () => {
					keep(access);
					return `The user keeps this file open for writing for the rest of this session, so later changes to it are not reviewed:${listed(access.write)}`;
				},
			};
		},
	});
	registerFileTools(true);

	// While the sandbox is off, the model is shown Pi's own tool: no `escalation`, and nothing about a sandbox.
	// Both tools run a call the same way, by the switch.
	const plainBash = defineTool({
		...piBash,
		execute: (toolCallId, params, signal, onUpdate, ctx) =>
			sandboxedBash.execute(toolCallId, params, signal, onUpdate, ctx),
	});

	const showStatus = (ctx: ExtensionContext): void => {
		const settings = settingsFor(ctx);
		const network = !("problem" in settings) && settings.network;
		ctx.ui.setStatus("sandbox", on ? (network ? "sandbox network on" : undefined) : "sandbox off");
	};

	const switchTo = (next: boolean, ctx: ExtensionContext): void => {
		on = next;
		pi.registerTool(on ? sandboxedBash : plainBash);
		registerFileTools(on);
		showStatus(ctx);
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
		instructionFiles.clear();
		const notes: string[] = [];
		for (const stage of "problem" in settings ? [] : modelStages(settings)) {
			const read = instructionFilesOf(stage, ctx);
			const failsBecause = (problem: string): void =>
				tell(ctx, `The ${stage.id} stage will fail every review, because ${problem}.`, "warning");
			const unusableModel = modelProblem(ctx, stage.model);
			if (unusableModel !== undefined) failsBecause(unusableModel);
			if ("problem" in read) {
				failsBecause(read.problem);
				continue;
			}
			if (read.untrusted.length > 0) {
				notes.push(
					`The ${stage.id} stage reviews without these instruction files, because you have not trusted this project:${listed(read.untrusted)}\nTrust the project with /trust, and it reads them from the next /reload or session on.`,
				);
			}
			const misnamed = read.missing.filter((path) => path !== DEFAULT_INSTRUCTION_FILE);
			if (misnamed.length > 0) {
				notes.push(
					`The ${stage.id} stage reviews without these instruction files, because nothing has their name, so check their spelling:${listed(misnamed)}`,
				);
			}
		}
		if (!ctx.hasUI) {
			if (notes.length > 0) console.error(notes.join("\n"));
			return;
		}
		if ("problem" in settings && on) {
			ctx.ui.notify(`Nothing runs, because ${settings.problem}`, "error");
		} else if ("problem" in settings) {
			ctx.ui.notify(`The sandbox is off. Switched on, it would run nothing, because ${settings.problem}`, "warning");
		} else if (offBySetting) {
			ctx.ui.notify(
				'The sandbox is off, because the settings say "enabled": false. bash commands and the file tools run with your full access, and nothing is reviewed. /sandbox on switches it on for this session.',
				"warning",
			);
		}
		if ("problem" in settings) return;
		if (notes.length > 0) ctx.ui.notify(notes.join("\n"), "info");
	});

	pi.on("input", (event, ctx) => {
		if (event.source === "extension") return;
		const settings = settingsFor(ctx);
		if (!("problem" in settings) && modelStages(settings).length > 0) {
			pi.appendEntry(PROMPT_ENTRY, promptMark(event.text));
		}
	});

	/**
	 * This machine's sandbox and the settings entry it refuses, if any, while the sandbox is on and the settings are
	 * right. Found here when no command has run yet, so that /sandbox already says what a command will meet.
	 */
	const sandboxNow = (ctx: ExtensionContext): { found: Engine | { problem: string }; refused?: string } | undefined => {
		const settings = on ? settingsFor(ctx) : undefined;
		if (settings === undefined || "problem" in settings) return undefined;
		const bySettings = resolvePolicy(settings, kept, placeOf(ctx));
		const found = engineFor(bySettings);
		const refused = entryOpeningHostProc(bySettings, found);
		return { found, ...(refused === undefined ? {} : { refused }) };
	};

	/**
	 * Says whether the sandbox is on, and when it is on with nothing able to run, says that too. `rules` follows
	 * the reason a sandbox that the settings allow cannot run.
	 */
	const report = (ctx: ExtensionContext, whenFine: string, rules = ""): void => {
		const settings = on ? settingsFor(ctx) : undefined;
		const now = sandboxNow(ctx);
		if (settings !== undefined && "problem" in settings) {
			ctx.ui.notify(`The sandbox is on. Nothing runs, because ${settings.problem}`, "error");
		} else if (now !== undefined && "problem" in now.found) {
			ctx.ui.notify(
				`The sandbox is on. Nothing runs, because the sandbox cannot start. ${now.found.problem}${rules}`,
				"error",
			);
		} else if (now?.refused !== undefined) {
			ctx.ui.notify(`The sandbox is on. Nothing runs, because ${now.refused}${rules}`, "error");
		} else {
			ctx.ui.notify(whenFine, "info");
		}
	};

	/** The network where it differs from the default, as text that follows the state of the switch. */
	const networkNote = (ctx: ExtensionContext): string => {
		if (sessionNetwork !== undefined) return ` The network is ${sessionNetwork ? "on" : "off"} for this session.`;
		const settings = settingsFor(ctx);
		return !("problem" in settings) && settings.network ? " The network is on, as the settings say." : "";
	};

	/** What a sandboxed command has beyond the defaults while the sandbox is on: the network and what the session added. */
	const beyondDefaults = (ctx: ExtensionContext): string =>
		[
			networkNote(ctx),
			...(kept.write.length > 0 ? [`\nThis session can also write:${listed(kept.write)}`] : []),
			...(kept.read.length > 0 ? [`\nThis session can also read:${listed(kept.read)}`] : []),
		].join("");

	/** Every path rule, one to a line: the settings' entries as they were written, then what the session opened. */
	const pathRules = (ctx: ExtensionContext): string => {
		const settings = settingsFor(ctx);
		if ("problem" in settings) return "";
		const absent = (path: string): string =>
			existsSync(path) ? "" : ON_MACOS ? "missing" : "missing, in force once it exists";
		const row = (mode: string, from: string, path: string, note: string): string =>
			`${mode.padEnd(5)}  ${from.padEnd(8)}  ${path}${note === "" ? "" : `  (${note})`}`;
		return `\nPaths:${listed([
			...settings.entries.map(({ spelling, mode, builtIn, target }) =>
				row(mode, builtIn ? "built in" : "settings", spelling, "unset" in target ? "not set" : absent(target.path)),
			),
			...kept.write.map((path) => row("write", "session", path, absent(path))),
			...kept.read.map((path) => row("read", "session", path, absent(path))),
		])}`;
	};

	const state = (ctx: ExtensionContext): string => {
		const held = `${networkNote(ctx)}${pathRules(ctx)}`;
		const found = sandboxNow(ctx)?.found;
		const hostProc = found !== undefined && !("problem" in found) && found.proc === "inherited";
		if (hostProc) saidHostProc = true;
		if (on) return `The sandbox is on. /sandbox off switches it.${hostProc ? ` ${HOST_PROC}` : ""}${held}`;
		return `The sandbox is off. /sandbox on switches it.${held === "" ? "" : ` This holds once it is on again.${held}`}`;
	};

	const whileOff = (): string => (on ? "" : " The sandbox is off now, so this counts once it is on again.");

	const openPath = (mode: "write" | "read", asked: string, ctx: ExtensionContext): void => {
		if (asked === "") {
			const example = mode === "write" ? "~/.cache/pip" : "~/.ssh/known_hosts";
			ctx.ui.notify(`/sandbox ${mode} takes a path, as in /sandbox ${mode} ${example}.`, "warning");
			return;
		}
		const settings = settingsFor(ctx);
		if ("problem" in settings) {
			ctx.ui.notify(`Nothing changed, because ${settings.problem}`, "error");
			return;
		}

		const where = placeOf(ctx);
		const path = absolutePath(asked, where);
		const now = resolvePolicy(settings, kept, where);
		const problem = mode === "write" ? whyNotWritable(path, now.readOnly, engineFor(now)) : undefined;
		const reach = modeAt(now.paths, path);
		const exists = existsSync(path);
		if (problem === "protected") {
			ctx.ui.notify(
				`${path} stays read-only in the sandbox whatever is opened. Only a command run with no sandbox can write there.`,
				"warning",
			);
		} else if (problem === "missing") {
			ctx.ui.notify(
				`${path} does not exist, and the sandbox can open only paths that do, so nothing was opened.`,
				"warning",
			);
		} else if (problem === "host /proc") {
			ctx.ui.notify(
				`${path} cannot be opened for writing where the sandbox keeps the host's /proc, because that would make /proc writable. Only a command run with no sandbox can write there.`,
				"warning",
			);
		} else if (mode === "read" && !exists) {
			ctx.ui.notify(`${path} does not exist, so nothing was opened.`, "warning");
		} else if (reach === "write" || reach === mode) {
			ctx.ui.notify(
				`Sandboxed commands and the file tools can already ${mode} ${path}.${exists ? "" : " It does not exist yet."}`,
				"info",
			);
		} else {
			keep({ write: [], read: [], [mode]: [path] });
			const holdsHome = mode === "write" && isInside(where.home, path);
			ctx.ui.notify(
				`Sandboxed commands and the file tools can ${mode} ${path} for the rest of this session.${
					holdsHome
						? " That takes in your home folder, with the files that run when a shell starts. A restart, /reload, /new, or /resume returns the session to what the settings say."
						: ""
				}${exists ? "" : " It does not exist yet, so a command can create it."}${whileOff()}`,
				holdsHome ? "warning" : "info",
			);
		}
	};

	const switchNetwork = (word: string, ctx: ExtensionContext): void => {
		const settings = settingsFor(ctx);
		if ("problem" in settings) {
			ctx.ui.notify(`Nothing changed, because ${settings.problem}`, "error");
			return;
		}

		const network = settings.network ? "on" : "off";
		if (word === "") {
			ctx.ui.notify(
				`The network is ${network} for sandboxed commands. /sandbox network ${settings.network ? "off" : "on"} switches it for this session.${
					on ? "" : " The sandbox is off now, so bash commands reach the network whatever this says."
				}`,
				"info",
			);
		} else if (word !== "on" && word !== "off") {
			ctx.ui.notify(`/sandbox network takes on or off, and the network is ${network} now.`, "warning");
		} else if (word === network) {
			ctx.ui.notify(`The network is already ${word} for sandboxed commands.`, "info");
		} else {
			sessionNetwork = word === "on";
			pi.appendEntry(NETWORK_ENTRY, { on: sessionNetwork });
			showStatus(ctx);
			if (sessionNetwork) {
				ctx.ui.notify(
					`The network is on for this session. Every sandboxed command can reach it, and nothing asks first. /sandbox network off switches it back, and a restart, /reload, /new, or /resume returns it to what the settings say.${whileOff()}`,
					"warning",
				);
			} else {
				ctx.ui.notify(
					`The network is off by default for this session.${on ? " A command can still reach it through an approval rule or an approved escalation." : whileOff()}`,
					"info",
				);
			}
		}
	};

	pi.registerCommand("sandbox", {
		description: "Switch the sandbox for bash and the file tools, or open a path or the network, for this session",
		getArgumentCompletions: (prefix) => {
			// A command typed in full, with or without a space after it, is offered nothing more, or Enter would
			// take an offer where it should send the command, and `/sandbox network` would become one that
			// switches the network.
			if (COMMAND_WORDS.includes(prefix.trimEnd())) return null;
			const words = COMMAND_WORDS.filter((word) => word.startsWith(prefix));
			const takesPath = (word: string): boolean => word === "write" || word === "read";
			return words.length > 0
				? words.map((word) => ({ value: takesPath(word) ? `${word} ` : word, label: word }))
				: null;
		},
		handler: async (args, ctx) => {
			const [, typed = "", rest = ""] = /^(\S*)\s*(.*)$/s.exec(args.trim()) ?? [];
			const word = typed.toLowerCase();
			if (word === "") {
				report(ctx, state(ctx), pathRules(ctx));
			} else if (word === "write" || word === "read") {
				openPath(word, unquoted(rest), ctx);
			} else if (word === "network") {
				switchNetwork(rest.toLowerCase(), ctx);
			} else if ((word !== "on" && word !== "off") || rest !== "") {
				ctx.ui.notify(
					`/sandbox takes nothing, on, off, write <path>, read <path>, network, or network on|off, and the sandbox is ${on ? "on" : "off"} now.`,
					"warning",
				);
			} else if (word === (on ? "on" : "off")) {
				report(ctx, `The sandbox is already ${word}.`);
			} else {
				switchTo(word === "on", ctx);
				pi.appendEntry(SWITCH_ENTRY, { on });
				if (on) report(ctx, `The sandbox is on.${beyondDefaults(ctx)}`);
				else {
					ctx.ui.notify(
						"The sandbox is off. bash commands and the file tools run with your full access, and nothing is reviewed. /sandbox on switches it back on, and a restart, /reload, /new, or /resume returns it to what the settings say.",
						"warning",
					);
				}
			}
		},
	});
}

/** Paths one to a line, since a path can hold a space or a comma itself. */
function listed(paths: readonly string[]): string {
	return paths.map((path) => `\n  ${path}`).join("");
}

/** The path as it was typed, without the pair of quotes people put around one that holds a space. */
function unquoted(text: string): string {
	return /^(["'])(.*)\1$/s.exec(text)?.[2] ?? text;
}

function placeOf(ctx: { cwd: string }): { cwd: string; home: string } {
	return { cwd: ctx.cwd, home: homedir() };
}

/** The access a command runs with once the paths kept for the session are added to what it was approved for. */
function withKept(kept: SpecificAccess, access: "sandbox" | SpecificAccess): SpecificAccess {
	if (access === "sandbox") return kept;
	return { network: access.network, write: [...kept.write, ...access.write], read: [...kept.read, ...access.read] };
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

/**
 * The model's escalation as reviewers read it: every path is absolute, and what `byDefault` gives, the sandbox a
 * command gets without asking, is left out, so reviewers see only what is new. An escalation with nothing new is
 * none at all, and the command is then reviewed exactly as if the model had sent it without one.
 */
function resolveEscalation(
	escalation: NonNullable<Static<typeof parameters>["escalation"]>,
	where: { cwd: string; home: string },
	byDefault: SandboxPolicy,
): Escalation | null {
	if (escalation.access === "full") return { reason: escalation.reason, access: "full" };

	const absolute = (path: string): string => absolutePath(path, where);
	const access = {
		network: (escalation.access.network ?? false) && !byDefault.network,
		write: (escalation.access.write ?? [])
			.map(absolute)
			.filter((path) => modeAt(byDefault.paths, path) !== "write" || isProtected(path, byDefault.readOnly)),
		read: (escalation.access.read ?? []).map(absolute).filter((path) => modeAt(byDefault.paths, path) === "deny"),
	};
	const nothingNew = !access.network && access.write.length === 0 && access.read.length === 0;
	return nothingNew ? null : { reason: escalation.reason, access };
}

/** Why opening `path` for writing could not do what it asks for, known before anyone is asked to approve it. */
function whyNotWritable(
	path: string,
	readOnly: readonly ProtectedPath[],
	engine: Engine | { problem: string },
): "missing" | "protected" | "host /proc" | undefined {
	if (process.platform === "linux" && !existsSync(path)) return "missing";
	if (isProtected(path, readOnly)) return "protected";
	return opensHostProc(path, engine) ? "host /proc" : undefined;
}

/** Whether the sandbox keeps the host's /proc and opening `path` for writing would make it writable, which no rule may. */
function opensHostProc(path: string, engine: Engine | { problem: string }): boolean {
	return !("problem" in engine) && engine.proc === "inherited" && takesInProc(path);
}

/** Why no command can run, when the settings open a path for writing that `opensHostProc`. Only the user can change that. */
function entryOpeningHostProc(bySettings: SandboxPolicy, engine: Engine | { problem: string }): string | undefined {
	const entry = bySettings.paths.find((rule) => rule.mode === "write" && opensHostProc(rule.path, engine));
	if (entry === undefined) return undefined;
	return `the settings open ${entry.path} for writing, and that would make /proc writable where the sandbox keeps the host's /proc. Only the user can settle this, by changing that entry of sandbox.paths and running /reload, or by running commands without the sandbox with /sandbox off.`;
}

/** What the user is told when the sandbox keeps the host's /proc. */
export const HOST_PROC =
	"The kernel here refuses the sandbox a /proc of its own, so sandboxed commands see the host's /proc, read-only, and can list every process it shows. They still cannot signal those processes, and no path that takes in /proc can be made writable.";

/** Says something to the user: on the screen when Pi has one, and otherwise on the error stream, as in print mode. */
function tell(ctx: ExtensionContext, message: string, level: "info" | "warning"): void {
	if (ctx.hasUI) ctx.ui.notify(message, level);
	else console.error(message);
}

/**
 * Whether the user decided to trust this project: Pi saved their yes for it, or they started Pi in it with
 * --approve. Pi's own answer is not enough. It is also yes for a folder that holds nothing needing the
 * decision, such as a fresh clone with only an AGENTS.md, and for a subagent child, which runs in this process
 * with its parent's answer and may be in another folder altogether.
 */
function userTrustsProject(ctx: { cwd: string; isProjectTrusted(): boolean }): boolean {
	if (!ctx.isProjectTrusted()) return false;
	const where = placeOf(ctx);
	const approvedAtStart =
		parseArgs(process.argv.slice(2)).projectTrustOverride === true &&
		isInside(absolutePath(".", where), absolutePath(process.cwd(), where));
	return approvedAtStart || new ProjectTrustStore(getAgentDir()).get(ctx.cwd) === true;
}

/** The settings files Pi loads here. It leaves out the project's file until the user trusts the project. */
function settingsFiles(ctx: { cwd: string; isProjectTrusted(): boolean }): string[] {
	const global = join(getAgentDir(), "settings.json");
	return ctx.isProjectTrusted() ? [global, join(ctx.cwd, CONFIG_DIR_NAME, "settings.json")] : [global];
}

function textOf(content: readonly { type: string; text?: string }[]): string {
	return content.map((part) => part.text ?? "").join("\n");
}
