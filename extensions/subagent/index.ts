import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { CredentialStore } from "@earendil-works/pi-ai";
import {
	type ExtensionAPI,
	type ExtensionContext,
	getAgentDir,
	hasTrustRequiringProjectResources,
	type ModelRegistry,
	ProjectTrustStore,
} from "@earendil-works/pi-coding-agent";
import { canAcceptPrompt, createOutbox } from "./delivery.ts";
import { launchedByT3Code, parentFlags } from "../shared/t3.ts";
import { startChild } from "./launch.ts";
import { SubagentRegistry } from "./registry.ts";
import { completionPrefix } from "./result.ts";
import { runSubagent, subagentParams } from "./run.ts";
import { readSubagentSettings } from "./settings.ts";
import { installSubagentUi, subagentToolRenderers } from "./ui.ts";
import { createWorktree } from "./worktree.ts";

const SELF_DIR = dirname(fileURLToPath(import.meta.url));

// A notice sent during session_shutdown is wiped when Pi draws the next session, and /reload
// re-evaluates this module, so the handoff lives on the process instead.
const SHUTDOWN_NOTICE = Symbol.for("pi-extensions.subagent.shutdown-notice");
const handoff = globalThis as { [SHUTDOWN_NOTICE]?: string };

const DESCRIPTION = `Delegate a task to a subagent: a separate Pi agent session with its own context window, running in this process with the same tools, skills, and project instructions.

Modes: "background" (default) returns at once and the result arrives later as a user message beginning ${completionPrefix("<title>")}; reports that finish together arrive in one message. Keep working or end your turn, never poll. "foreground" blocks until the child finishes and returns its report here.
Context: "fresh" (default) gives the child only your task text, so write a self-contained brief with every path, constraint, and acceptance criterion. "fork" copies this conversation into the child first, so the brief can refer to what was discussed.
Location: "cwd" runs the child in another directory. "isolation": "worktree" creates a new git worktree and branch from "from" (default HEAD) of the repo containing cwd and runs the child there; the worktree is left for you to inspect or clean up.
Model: "model" accepts provider/id, an id, or a unique substring such as "opus", "sonnet", "luna"; "effort" is the thinking level. Both default to this session's.`;

export default function subagentExtension(pi: ExtensionAPI) {
	const flags = parentFlags(process.argv.slice(2), process.cwd());
	// T3 records only the turns it starts, so a background report, which starts its own turn, never
	// reaches the thread. Under T3, delegation belongs to its delegate_task tool.
	if (launchedByT3Code(process.env, flags)) return;

	const registry = new SubagentRegistry();
	const trustStore = new ProjectTrustStore(getAgentDir());
	let parentCtx: ExtensionContext | undefined;
	// Set when this session is being replaced or Pi quits. Children that settle afterwards must not
	// touch the stale context or deliver messages.
	let closed = false;

	const notify = (message: string, type: "warning" | "error" = "error") => {
		if (!closed && parentCtx?.hasUI) parentCtx.ui.notify(message, type);
	};
	const outbox = createOutbox({
		canAccept: () => parentCtx === undefined || canAcceptPrompt(parentCtx),
		// Always steer: Pi starts a new turn when idle, and queues when a turn is already running.
		send: (text) => pi.sendUserMessage(text, { deliverAs: "steer" }),
		park: (text) =>
			pi.sendMessage({ customType: "subagent-report", content: text, display: true }, { deliverAs: "nextTurn" }),
		notifyStuck: (count) =>
			notify(
				`${count} subagent report${count === 1 ? "" : "s"} could not be delivered while the session stayed busy; included in the next turn instead.`,
				"warning",
			),
	});

	pi.on("session_start", (_event, ctx) => {
		parentCtx = ctx;
		const notice = handoff[SHUTDOWN_NOTICE];
		if (notice && ctx.hasUI) {
			delete handoff[SHUTDOWN_NOTICE];
			ctx.ui.notify(notice, "warning");
		}
	});
	// Pi clears its compaction guard only after these handlers return, so each flush re-checks.
	pi.on("session_compact", () => outbox.flush());
	pi.on("session_compact_failed", () => outbox.flush());
	pi.on("session_tree", () => outbox.flush());
	pi.on("agent_settled", () => outbox.flush());
	pi.on("session_shutdown", (event) => {
		const running = registry.running();
		if (running.length > 0 && event.reason !== "quit") {
			const names = running
				.map((child) => (child.sessionFile ? `${child.title} (${child.sessionFile})` : child.title))
				.join("; ");
			handoff[SHUTDOWN_NOTICE] =
				`Cancelled ${running.length} running subagent${running.length === 1 ? "" : "s"} when the previous session ended: ${names}`;
		}
		closed = true;
		parentCtx = undefined;
		outbox.close();
		registry.abortAll();
	});
	installSubagentUi(pi, registry, () => parentCtx);

	pi.registerTool({
		name: "subagent",
		label: "Subagent",
		description: DESCRIPTION,
		exposure: "model-only",
		promptSnippet:
			"subagent: delegate a task to a separate agent session (background by default, optional worktree, fork, model, effort)",
		promptGuidelines: [
			"Delegate self-contained work with the subagent tool; a fresh child cannot see this conversation, so put every path, constraint, and acceptance criterion in the task.",
			"A background subagent reports back as a user message; do not poll or wait for it, continue with other work or end your turn.",
		],
		parameters: subagentParams,
		...subagentToolRenderers,

		async execute(toolCallId, params, signal, onUpdate, ctx) {
			parentCtx = ctx;
			const settings = readSubagentSettings(pi.getSettings() as Record<string, unknown>);
			const parent = {
				cwd: ctx.cwd,
				model: ctx.model,
				credentials: parentCredentials(ctx.modelRegistry),
				thinkingLevel: ctx.thinkingLevel,
				scopedModels: ctx.scopedModels.map((entry) => entry.model),
				availableModels: ctx.modelRegistry.getAvailable(),
				activeTools: pi.getActiveTools(),
				projectTrusted: ctx.isProjectTrusted(),
				sessionFile: ctx.sessionManager.getSessionFile(),
				leafId: ctx.sessionManager.getLeafId(),
				branch: ctx.sessionManager.getBranch(),
			};
			return runSubagent(
				{ params, toolCallId, signal, onUpdate, parent },
				{
					settings,
					flags,
					registry,
					startChild,
					createWorktree: (request) =>
						createWorktree({
							exec: (command, args, options) => pi.exec(command, args, options),
							cwd: request.cwd,
							slug: request.slug,
							from: request.from,
							template: settings.worktreePath,
							branchTemplate: settings.worktreeBranch,
							env: process.env,
							home: homedir(),
							exists: existsSync,
						}),
					deliver: (report) => outbox.push(report),
					notify,
					trust: { storedDecision: (cwd) => trustStore.get(cwd), requiresTrust: hasTrustRequiringProjectResources },
					selfDir: SELF_DIR,
					now: Date.now,
				},
			);
		},
	});
}

/**
 * The parent's credential store holds what Pi keeps only in memory: a --api-key and refreshed OAuth
 * tokens. Neither ModelRegistry nor ModelRuntime exposes it, so it is read through the fields that
 * wrap it; when a Pi version changes them, the child reads credentials from the agent dir instead.
 */
function parentCredentials(registry: ModelRegistry): CredentialStore | undefined {
	const runtime = (registry as unknown as { runtime?: { credentials?: unknown } }).runtime;
	const credentials = runtime?.credentials as Partial<CredentialStore> | undefined;
	return typeof credentials?.read === "function" && typeof credentials.modify === "function"
		? (credentials as CredentialStore)
		: undefined;
}
