import { type Access, describeAccess, isRecord } from "../access.ts";
import { patchBody } from "./patch.ts";
import { accessAsked, type ReviewContext, type ReviewRequest, type StageOutcome } from "./review.ts";

/** The two dialogs the human stage needs. Each resolves to undefined when the user dismisses it. */
export interface Prompter {
	select(title: string, options: string[]): Promise<string | undefined>;
	input(title: string, placeholder?: string): Promise<string | undefined>;
}

const APPROVE = "Approve";
const APPROVE_AND_KEEP = "Approve, and keep the paths for this session";
const DENY = "Deny";

/** Asks the user to approve or deny, showing what earlier stages left. */
export async function reviewWithHuman(
	prompter: Prompter,
	request: ReviewRequest,
	context: ReviewContext,
): Promise<StageOutcome> {
	const access = accessAsked(request);
	const shown = context.slice(0, 5);
	const hiddenNotes = context.length - shown.length;
	const reason = request.tool === "bash" ? request.escalation?.reason : undefined;
	const question = [
		...asked(request, access),
		"",
		clip(request.tool === "bash" ? request.command : patchBody(request.patch), 10, 600),
		...(reason === undefined ? [] : ["", `Reason: ${clip(reason, 3, 300)}`]),
		...shown.map((entry) => clip(leftBy(entry), 1, 300)),
		...(hiddenNotes > 0 ? [`… ${hiddenNotes} more notes from earlier stages not shown here`] : []),
	].join("\n");

	const namesPaths = typeof access === "object" && access.write.length + access.read.length > 0;
	const choice = await prompter.select(question, namesPaths ? [APPROVE, APPROVE_AND_KEEP, DENY] : [APPROVE, DENY]);
	if (choice === APPROVE) return { outcome: "approve", access, reason: "approved by user" };
	if (choice === APPROVE_AND_KEEP) {
		return { outcome: "approve", access, reason: "approved by user for the session", keepPaths: true };
	}
	if (choice === undefined) return { outcome: "deny", reason: "The user dismissed the question." };

	const note = await prompter.input("Tell the model why (optional)");
	return { outcome: "deny", reason: note?.trim() || "The user denied the request without a note." };
}

/** What an earlier stage left, in words when it is an opinion or a failure, which the pipeline writes itself. */
function leftBy(entry: ReviewContext[number]): string {
	const data: unknown = entry.data;
	if (isRecord(data)) {
		const { outcome, reason, error } = data;
		if ((outcome === "approve" || outcome === "deny") && typeof reason === "string") {
			return `${entry.stage} would ${outcome}: ${reason}`;
		}
		if (typeof error === "string") return `${entry.stage}: ${error}`;
	}
	return `${entry.stage}: ${JSON.stringify(data)}`;
}

/** What is asked, on one line, or with each thing on a line of its own when there are several to read through. */
function asked(request: ReviewRequest, access: Access): string[] {
	if (request.tool !== "bash") return [`Let ${request.tool} change this file with ${describeAccess(access)}?`];

	const extras =
		typeof access === "string"
			? []
			: [
					...(access.network ? ["network"] : []),
					...access.write.map((path) => `write ${path}`),
					...access.read.map((path) => `read ${path}`),
				];
	if (extras.length < 2) return [`Run this command with ${describeAccess(access)}?`];
	return ["Run this command with the sandbox plus all of this?", ...extras.map((extra) => `  ${extra}`)];
}

/** Cuts text so the question and the choices stay on screen with it. The whole command or change is in the tool call itself. */
function clip(text: string, maxLines: number, maxChars: number): string {
	const lines = text.split("\n");
	const kept = lines.slice(0, maxLines).join("\n").slice(0, maxChars);
	if (kept.length === text.length) return text;

	const hiddenLines = lines.length - kept.split("\n").length;
	const hidden = hiddenLines > 0 ? `${hiddenLines} more lines` : `${text.length - kept.length} more characters`;
	return `${kept}\n… ${hidden} not shown here`;
}
