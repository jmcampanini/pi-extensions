import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { createBashToolDefinition, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { sandboxCommand, sandboxProblem } from "./engine.ts";
import { sandboxBlockHint } from "./hint.ts";
import { absolutePath, resolvePolicy } from "./policy.ts";
import { type Escalation, review } from "./review.ts";
import { readSandboxSettings } from "./settings.ts";
import { buildStages } from "./stages.ts";

/** Custom session entry that records each decision with the context the stages left. */
export const DECISION_ENTRY = "sandbox-decision";

const SANDBOX_DESCRIPTION = [
	"Commands run inside a sandbox. Unless the user's settings say otherwise, a sandboxed command has no network access, can write only inside the working directory and /tmp, and cannot read some credential folders.",
	'To run a command the sandbox would block, send `escalation` with a `reason` and the `access` it needs. Ask for specific access where you can: `network`, `write` paths, and `read` paths, where every write path must already exist. Ask for "full" only when the command cannot work inside a sandbox at all.',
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
							write: Type.Optional(Type.Array(Type.String(), { description: "Existing paths to make writable" })),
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
	const builtIn = createBashToolDefinition(process.cwd());

	pi.registerTool({
		...builtIn,
		description: `${builtIn.description} ${SANDBOX_DESCRIPTION}`,
		promptGuidelines: [
			...(builtIn.promptGuidelines ?? []),
			"Any bash command may be sent without `escalation`: the sandbox blocks only what it must, and the error then says so. Add `escalation` when the command plainly needs the network or files outside the working directory, or after the sandbox blocked it.",
		],
		parameters,
		async execute(toolCallId, { command, timeout, escalation }, signal, onUpdate, ctx) {
			const unavailable = sandboxProblem();
			if (unavailable !== undefined) throw new Error(`Nothing runs, because the sandbox cannot start. ${unavailable}`);

			const settings = readSettings(pi);
			const where = { cwd: ctx.cwd, home: homedir() };
			const asked: Escalation | null =
				escalation === undefined
					? null
					: {
							reason: escalation.reason,
							access:
								escalation.access === "full"
									? "full"
									: {
											network: escalation.access.network ?? false,
											write: escalation.access.write ?? [],
											read: escalation.access.read ?? [],
										},
						};
			if (asked !== null && asked.access !== "full" && process.platform === "linux") {
				const missing = asked.access.write.find((path) => !existsSync(absolutePath(path, where)));
				if (missing !== undefined) {
					throw new Error(
						`The write path ${missing} does not exist, and the sandbox can open only paths that do. Ask for a folder that exists.`,
					);
				}
			}

			const request = { id: randomUUID(), toolCallId, command, cwd: ctx.cwd, escalation: asked };
			const decision = await review(request, buildStages(settings.stages, ctx.hasUI ? ctx.ui : undefined));
			pi.appendEntry(DECISION_ENTRY, decision);
			if (decision.decision === "deny") throw new Error(`Denied by ${decision.decidedBy}. ${decision.reason}`);

			const call = { command, ...(timeout === undefined ? {} : { timeout }) };
			if (decision.access === "full") return builtIn.execute(toolCallId, call, signal, onUpdate, ctx);

			const policy = resolvePolicy(settings, decision.access, where);
			const sandboxed = sandboxCommand(command, policy);
			try {
				const sandboxedBash = createBashToolDefinition(ctx.cwd, {
					spawnHook: (spawn) => ({ ...spawn, command: sandboxed.command }),
				});
				const result = await sandboxedBash.execute(toolCallId, call, signal, onUpdate, ctx);

				const hint = result.isError ? sandboxBlockHint(textOf(result.content), policy) : undefined;
				return hint === undefined ? result : { ...result, content: [...result.content, { type: "text", text: hint }] };
			} finally {
				sandboxed.cleanUp();
			}
		},
	});
}

function readSettings(pi: ExtensionAPI) {
	try {
		return readSandboxSettings(pi.getSettings() as Record<string, unknown>);
	} catch (error) {
		throw new Error(
			`Nothing runs, because the sandbox settings are wrong: ${error instanceof Error ? error.message : String(error)}.`,
			{
				cause: error,
			},
		);
	}
}

function textOf(content: readonly { type: string; text?: string }[]): string {
	return content.map((part) => part.text ?? "").join("\n");
}
