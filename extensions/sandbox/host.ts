import { createHash } from "node:crypto";
import { lstatSync, readFileSync, statSync } from "node:fs";
import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { isInside, pinPath } from "./engine/policy.ts";
import type { EvidenceEntry } from "./review/evidence.ts";
import type { Ask } from "./review/model.ts";
import type { TrustedFile } from "./review/policy.ts";
import type { ModelRef } from "./settings.ts";

/** Custom session entry that marks one prompt as typed by the user or sent over RPC, by the hash of its text. */
export const PROMPT_ENTRY = "sandbox-user-prompt";

export function promptMark(text: string): { sha256: string } {
	return { sha256: createHash("sha256").update(text).digest("hex") };
}

/**
 * The text as one fenced block. T3 Code shows a question through a Markdown renderer, which formats emphasis,
 * links, and paths under the home folder, and it shows a fenced block as written. The fence outgrows any run of
 * backticks in the text, so nothing in it can close the block early.
 */
export function fencedForT3Code(text: string): string {
	const longestRun = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
	const fence = "`".repeat(Math.max(3, longestRun + 1));
	return `${fence}text\n${text}\n${fence}`;
}

/**
 * What a reviewer may read of a session branch: the user's messages, the tool calls, and the tool results.
 * A mark vouches for one user message, the next one after it with exactly its text. A message with no mark
 * of its own is unverified: one an extension sent, one Pi expanded from a skill or a template, and a second
 * message that repeats what the user typed once. The call under review is left out, because the reviewer is
 * shown it apart.
 */
export function sessionEvidence(branch: readonly SessionEntry[], underReview: string): EvidenceEntry[] {
	const unused = new Map<unknown, number>();
	const evidence: EvidenceEntry[] = [];

	for (const entry of branch) {
		if (entry.type === "custom" && entry.customType === PROMPT_ENTRY) {
			const { sha256 } = entry.data as { sha256?: unknown };
			unused.set(sha256, (unused.get(sha256) ?? 0) + 1);
		}
		if (entry.type !== "message") continue;
		const { message } = entry;

		if (message.role === "user") {
			const text = textOf(message.content);
			const { sha256 } = promptMark(text);
			const marks = unused.get(sha256) ?? 0;
			if (marks > 0) unused.set(sha256, marks - 1);
			evidence.push({ kind: marks > 0 ? "user" : "unverified-user", text });
		} else if (message.role === "assistant") {
			for (const part of message.content) {
				if (part.type === "toolCall" && part.id !== underReview) {
					evidence.push({ kind: "tool-call", tool: part.name, input: JSON.stringify(part.arguments) });
				}
			}
		} else if (message.role === "toolResult") {
			evidence.push({ kind: "tool-result", tool: message.toolName, output: textOf(message.content) });
		}
	}
	return evidence;
}

function textOf(content: string | readonly { type: string; text?: string }[]): string {
	if (typeof content === "string") return content;
	return content.flatMap((part) => (part.type === "text" && part.text !== undefined ? [part.text] : [])).join("\n");
}

/** A stage's instruction files, with the ones left out because the project is not trusted and the ones nothing has the name of, or why the stage cannot use them. */
export type TrustedFiles = { files: TrustedFile[]; untrusted: string[]; missing: string[] } | { problem: string };

/** The most one instruction file may hold. A longer one is refused whole, since half an instruction can read as its opposite. */
const FILE_BYTES = 32_000;

/**
 * Reads the instruction files a reviewer trusts. A path nothing has the name of is left out. So is every file
 * of a project the user has not trusted, because what it says would count as the user's own word. A file is the
 * project's when the path as written, or the place it leads to, is inside the project. `projectTrusted` is
 * asked only when a file of the project is there to read. A name that is there and cannot be read, such as a
 * link to nothing, is a problem.
 */
export function readTrustedFiles(
	paths: readonly string[],
	where: { cwd: string; home: string },
	projectTrusted: () => boolean,
): TrustedFiles {
	const files: TrustedFile[] = [];
	const untrusted: string[] = [];
	const missing: string[] = [];
	let reading = "the instruction files";

	try {
		const project = pinPath(".", where);
		const ofProject = (path: string): boolean => isInside(path, project.spelled) || isInside(path, project.path);

		for (const path of paths) {
			const pinned = pinPath(path, where);
			reading = pinned.path;
			if (isMissing(pinned.spelled)) {
				missing.push(path);
				continue;
			}
			if ((ofProject(pinned.spelled) || ofProject(pinned.path)) && !projectTrusted()) {
				untrusted.push(path);
				continue;
			}
			const kind = statSync(pinned.path);
			if (!kind.isFile()) return { problem: `${pinned.path} is not a file, so the reviewer cannot read it` };
			if (kind.size > FILE_BYTES) {
				return {
					problem: `${pinned.path} is ${kind.size} bytes, more than the ${FILE_BYTES} a reviewer reads. Shorten it or take it out of the stage's files`,
				};
			}
			files.push({ path: pinned.path, text: readFileSync(pinned.path, "utf8") });
		}
	} catch (error) {
		return {
			problem: `the reviewer cannot read ${reading}: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
	return { files, untrusted, missing };
}

/**
 * Whether nothing has this name. A path that cannot be looked at counts as there, so that an untrusted project
 * cannot fail a stage with a broken link: its files are left out before anything follows them.
 */
function isMissing(path: string): boolean {
	try {
		return lstatSync(path, { throwIfNoEntry: false }) === undefined;
	} catch {
		return false;
	}
}

/** The thinking level every review runs at. */
const REASONING = "low";

type ModelSource = Pick<ExtensionContext, "modelRegistry">;

/** Why Pi cannot ask this model, when it cannot, with what to change. */
export function modelProblem(ctx: ModelSource, ref: ModelRef): string | undefined {
	const name = `${ref.provider}/${ref.id}`;
	const model = ctx.modelRegistry.find(ref.provider, ref.id);
	if (model === undefined) {
		return `Pi has no model ${name}. Check the stage's model setting, or add the model to models.json as the sandbox README shows, then run /reload`;
	}
	if (!ctx.modelRegistry.hasConfiguredAuth(model)) {
		return `Pi has no credentials for ${name}. Sign in to its provider with /login or set its API key, then run /reload`;
	}
	return undefined;
}

/** Reaches a model through Pi, with a cache key of the session's own so that later reviews reuse the start of earlier ones. */
export function connectModel(ctx: ModelSource & Pick<ExtensionContext, "sessionManager">, ref: ModelRef): Ask {
	const name = `${ref.provider}/${ref.id}`;
	const model = ctx.modelRegistry.find(ref.provider, ref.id);
	const problem = modelProblem(ctx, ref);
	if (model === undefined || problem !== undefined) throw new Error(problem);

	return async (prompt, signal) => {
		const answer = await ctx.modelRegistry
			.streamSimple(
				model,
				{
					systemPrompt: prompt.system,
					messages: [
						{ role: "user", content: prompt.parts.map((text) => ({ type: "text", text })), timestamp: Date.now() },
					],
				},
				{ reasoning: REASONING, signal, sessionId: `sandbox-review:${ctx.sessionManager.getSessionId()}` },
			)
			.result();
		if (answer.stopReason !== "stop")
			throw new Error(answer.errorMessage ?? `${name} stopped with ${answer.stopReason}`);
		return answer.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
	};
}
