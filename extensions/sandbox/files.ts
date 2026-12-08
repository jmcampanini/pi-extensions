import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { dirname } from "node:path";
import {
	createEditToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
	defineTool,
	type EditOperations,
	type ExtensionAPI,
	type ExtensionContext,
	type ReadOperations,
	type WriteOperations,
} from "@earendil-works/pi-coding-agent";
import type { Access, SpecificAccess } from "./access.ts";
import type { Engine } from "./engine/engine.ts";
import { FileFailure, type FileOperation, helperProgram, runHelper, streamHelper } from "./engine/helper.ts";
import { absolutePath, isProtected, modeAt, type SandboxPolicy, withoutProtection } from "./engine/policy.ts";
import { imageTypeOf } from "./image-type.ts";
import { editPatch, writePatch } from "./review/patch.ts";
import type { ReviewRequest } from "./review/review.ts";
import type { SandboxSettings } from "./settings.ts";

/** What a call runs with while the sandbox is on. `bySettings` is what a call gets with nothing approved for it. */
export interface Ready {
	settings: SandboxSettings;
	where: { cwd: string; home: string };
	bySettings: SandboxPolicy;
	sandbox: Engine;
}

/** The parts of one tool call a review needs. */
export interface Call {
	ctx: ExtensionContext;
	signal: AbortSignal | undefined;
	/** Tells the user what the call is waiting for. */
	progress: (message: string) => void;
}

/** What the file tools need from the extension that holds the sandbox's switch, settings, and session. */
export interface FileToolHost {
	on(): boolean;
	/** Throws, for the model to read, when nothing can run. */
	ready(ctx: ExtensionContext): Ready;
	/**
	 * Has the stages decide a change, and throws their denial. Resolves to the access they approved and, when the
	 * user chose to keep the file open for the session, `keep`, which keeps it and gives a note for the model.
	 * Nothing is kept until `keep` is called.
	 */
	approve(
		request: ReviewRequest,
		settings: SandboxSettings,
		call: Call,
	): Promise<{ access: Access; keep?: () => string }>;
	/** The policy a call runs under: `access` on top of what the session keeps open. */
	policyWith(settings: SandboxSettings, access: "sandbox" | SpecificAccess, where: Ready["where"]): SandboxPolicy;
}

const READ_GUIDELINE =
	"read opens files inside the sandbox, so it cannot open a path the user's sandbox settings hide. Reading any other file needs nothing.";

const CHANGE_GUIDELINE = (tool: string): string =>
	`${tool} changes files inside the sandbox. A change outside the working directory, the repository's git folder, /tmp, and $TMPDIR is reviewed first, sometimes by the user. The review starts by itself, so send the call as usual. A path the user's sandbox settings hide cannot be changed.`;

/**
 * Registers `read`, `write`, and `edit` in place of Pi's own. Each is Pi's tool with its file operations run by a
 * helper inside the sandbox. The returned function registers the tools for the sandbox being on or off: while it
 * is off the model is shown Pi's own tools, with nothing about a sandbox, and both kinds run a call by the switch.
 * None is active just for being registered, so the user's choice of tools decides as it does for Pi's own.
 *
 * Pi draws an edit's diff as soon as the call is whole, from a read of its own that no sandbox holds. The sandboxed
 * edit tells Pi the call is not whole yet, so Pi draws the diff from the result alone.
 */
export function fileTools(pi: ExtensionAPI, host: FileToolHost): (on: boolean) => void {
	const piRead = { ...createReadToolDefinition(process.cwd()), defaultActive: false };
	const piWrite = { ...createWriteToolDefinition(process.cwd()), defaultActive: false };
	const piEdit = { ...createEditToolDefinition(process.cwd()), defaultActive: false };
	const drawEditCall = piEdit.renderCall;
	const readOptions = () => ({ autoResizeImages: pi.getSettings().images?.autoResize ?? true });

	const read = defineTool({
		...piRead,
		promptGuidelines: [...(piRead.promptGuidelines ?? []), READ_GUIDELINE],
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			const sandboxed = host.on() ? { operations: readOperations(host, { ctx, signal }) } : {};
			const own = createReadToolDefinition(ctx.cwd, { ...readOptions(), ...sandboxed });
			return own.execute(toolCallId, params, signal, onUpdate, ctx);
		},
	});

	const write = defineTool({
		...piWrite,
		promptGuidelines: [...(piWrite.promptGuidelines ?? []), CHANGE_GUIDELINE("write")],
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			if (!host.on()) return createWriteToolDefinition(ctx.cwd).execute(toolCallId, params, signal, onUpdate, ctx);
			const change = changeOperations(
				host,
				{ tool: "write", toolCallId, patch: (target) => writePatch(target, params.content, existsSync(target)) },
				{ ctx, signal, progress: progressOn(onUpdate) },
			);
			const own = createWriteToolDefinition(ctx.cwd, { operations: change.write });
			return change.finish(own.execute(toolCallId, params, signal, onUpdate, ctx));
		},
	});

	const edit = defineTool({
		...piEdit,
		promptGuidelines: [...(piEdit.promptGuidelines ?? []), CHANGE_GUIDELINE("edit")],
		...(drawEditCall === undefined
			? {}
			: {
					renderCall: (...[args, theme, context]: Parameters<typeof drawEditCall>) =>
						drawEditCall(args, theme, { ...context, argsComplete: false }),
				}),
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			if (!host.on()) return createEditToolDefinition(ctx.cwd).execute(toolCallId, params, signal, onUpdate, ctx);
			const change = changeOperations(
				host,
				{ tool: "edit", toolCallId, patch: (target) => editPatch(target, params.edits) },
				{ ctx, signal, progress: progressOn(onUpdate) },
			);
			const own = createEditToolDefinition(ctx.cwd, { operations: change.edit });
			return change.finish(own.execute(toolCallId, params, signal, onUpdate, ctx));
		},
	});

	const plainRead = defineTool({ ...piRead, execute: (...call) => read.execute(...call) });
	const plainWrite = defineTool({ ...piWrite, execute: (...call) => write.execute(...call) });
	const plainEdit = defineTool({ ...piEdit, execute: (...call) => edit.execute(...call) });

	return (on) => {
		pi.registerTool(on ? read : plainRead);
		pi.registerTool(on ? write : plainWrite);
		pi.registerTool(on ? edit : plainEdit);
	};
}

/** Shows the user `message` as the call's progress. */
export function progressOn<Details>(
	onUpdate:
		| ((partial: { content: { type: "text"; text: string }[]; details: Details | undefined }) => void)
		| undefined,
): Call["progress"] {
	return (message) => onUpdate?.({ content: [{ type: "text", text: message }], details: undefined });
}

/**
 * Throws, for the model to read, when the settings hide `path` as it is spelled or the place it leads to now.
 * This is what gives a hidden path its message, with what changes that. One approved escalation opens the path
 * for its own command only, so the message says what opens it for the tool as well. The message is the same
 * whether or not the path exists, so it tells nothing of what a hidden folder holds. What this check misses the
 * sandbox still refuses, in the kernel's words.
 */
function refuseHidden(path: string, tool: "read" | "write" | "edit", { where, bySettings }: Ready): void {
	for (const place of [path, absolutePath(path, where)]) {
		if (modeAt(bySettings.paths, place) !== "deny") continue;
		const hidden = `${place} is hidden by the user's sandbox settings, so ${tool} cannot ${tool === "read" ? "open" : "change"} it.`;
		if (tool === "read") {
			throw new Error(
				`${hidden} A bash command with a read escalation can read what is there. The read tool opens it only after the user keeps that escalation's path for the session, or types /sandbox read with the path.`,
			);
		}
		if (isProtected(place, bySettings.readOnly)) {
			throw new Error(
				`${hidden} The sandbox also keeps it read-only whatever is granted, so only a bash command with "full" access changes it.`,
			);
		}
		throw new Error(
			`${hidden} A bash command with a write escalation can change it. The ${tool} tool changes it only after the user keeps that escalation's path for the session, or types /sandbox write with the path. The path to name is the file, or the nearest folder that exists when the file is still to be made.`,
		);
	}
}

/**
 * Throws, for the model to read, when `file` is there and is nothing a change can be made to. An edit takes a
 * regular file only, since it reads what it changes to its end, which a pipe or a device may never reach, or gives
 * only once.
 */
function refuseNoFile(file: string, tool: "write" | "edit"): void {
	const stats = statSync(file, { throwIfNoEntry: false });
	if (stats?.isDirectory()) throw new Error(`${file} is a folder, and ${tool} changes files only.`);
	if (tool === "edit" && stats !== undefined && !stats.isFile()) {
		throw new Error(`${file} is not a regular file, and edit changes regular files only.`);
	}
}

/**
 * The read tool's file operations for one call, each run by a helper in the sandbox a command gets with no
 * escalation. The helper is given the path as Pi spells it, so the sandbox is what follows it: a path that
 * means the reading process, such as `/proc/self`, means the helper there.
 */
function readOperations(host: FileToolHost, { ctx, signal }: Pick<Call, "ctx" | "signal">): ReadOperations {
	const ready = host.ready(ctx);
	const launch = (operation: FileOperation, path: string) => {
		refuseHidden(path, "read", ready);
		const policy = host.policyWith(ready.settings, "sandbox", ready.where);
		return ready.sandbox.launch(helperProgram(operation, path), policy);
	};

	return {
		access: async (path) => {
			await runHelper(launch("access-read", path), undefined, signal);
		},
		readFile: (path) => runHelper(launch("read", path), undefined, signal),
		detectImageMimeType: async (path) => imageTypeOf(await runHelper(launch("head", path), undefined, signal)),
		createReadStream: (path, options) => streamHelper(launch("read", path), options.signal),
	};
}

/**
 * The file operations of one write or edit call. Pi names the file only when it calls an operation, so the first
 * operation is where the call's file is found: a helper in the sandbox a command gets with no escalation
 * follows the path, so a path that leads nowhere in that sandbox leads nowhere here. Every operation of the call
 * is then done to that file, whatever the path leads to by then.
 *
 * The file is looked at and read in that same sandbox. Only the write may need more, and it is where the policy
 * is asked and a change beyond the sandbox is reviewed. By then Pi has matched an edit against the file, so
 * nobody is asked about a change that cannot be made. A file the user chose in the review to keep open is kept only
 * once the change is written, since what is at the path when a change fails may not be the file the user was asked
 * about. Pi asks to make the file's folder before it names the file, so that does nothing, and the helper makes the
 * folders as it makes the file, in one sandbox.
 */
function changeOperations(
	host: FileToolHost,
	change: { tool: "write" | "edit"; toolCallId: string; patch(file: string): string },
	call: Call,
): {
	write: WriteOperations;
	edit: EditOperations;
	/** Pi's result with what the review left for the model, or this call's own refusal where Pi worded one of its own around it. */
	finish<Result extends { content: readonly unknown[] }>(running: Promise<Result>): Promise<Result>;
} {
	const ready = host.ready(call.ctx);
	const { settings, where, bySettings, sandbox } = ready;
	const unescalated = (): SandboxPolicy => host.policyWith(settings, "sandbox", where);
	const inSandbox = (operation: FileOperation, file: string, policy: SandboxPolicy, input?: Buffer): Promise<Buffer> =>
		runHelper(sandbox.launch(helperProgram(operation, file), policy), input, call.signal);
	let note: string | undefined;
	let refusal: Error | undefined;
	let keepOnceWritten: (() => string) | undefined;

	const find = async (path: string): Promise<string> => {
		refuseHidden(path, change.tool, ready);
		const file = (await inSandbox("resolve", path, unescalated())).toString("utf8");
		refuseHidden(file, change.tool, ready);
		refuseNoFile(file, change.tool);
		return file;
	};
	let found: Promise<string> | undefined;
	const fileAt = (path: string): Promise<string> =>
		(found ??= find(path).catch((error: unknown) => {
			refusal = error instanceof Error ? error : new Error(String(error));
			throw refusal;
		}));

	/** What the file holds now, or nothing when no file can be read there any more. */
	const readNow = (file: string): Promise<Buffer | undefined> =>
		inSandbox("read", file, unescalated()).catch((error: unknown) => {
			if (error instanceof FileFailure) return undefined;
			throw error;
		});

	/**
	 * The sandbox the file may be written in, with the review that takes when the sandbox does not give it. What the
	 * sandbox opens is worked out at each launch, since a file that was there before a review can be gone after it.
	 * An edit was worked out from the file as it read before the review, which can take a person a while, so once
	 * the edit is approved the file is read again, and the edit is refused if it reads differently or cannot be read.
	 */
	const policyToWrite = async (file: string, read?: Buffer): Promise<SandboxPolicy> => {
		const opened = (): string => (existsSync(file) ? file : openedToCreate(file));
		const keptReadOnly = isProtected(file, bySettings.readOnly);
		if (!keptReadOnly && modeAt(bySettings.paths, file) === "write") {
			return host.policyWith(settings, withWrite("sandbox", opened()), where);
		}

		const approved = await host.approve(
			{
				id: randomUUID(),
				toolCallId: change.toolCallId,
				cwd: call.ctx.cwd,
				tool: change.tool,
				path: file,
				patch: change.patch(file),
				access: keptReadOnly ? "full" : { network: false, write: [file], read: [] },
			},
			settings,
			call,
		);
		keepOnceWritten = approved.keep;
		if (read !== undefined) {
			const now = await readNow(file);
			if (now === undefined) {
				throw new Error(
					`${file} could not be read again after this edit was reviewed, so nothing was written. Check what is there now before changing it again.`,
				);
			}
			if (!now.equals(read)) {
				throw new Error(
					`${file} changed while this edit was reviewed, so nothing was written. Read it and send the edit again.`,
				);
			}
		}
		if (approved.access === "full") return withoutProtection(unescalated(), file, opened());
		return host.policyWith(settings, withWrite(approved.access, opened()), where);
	};

	const writeTo = async (operation: "write" | "create", file: string, content: string, read?: Buffer) => {
		await inSandbox(operation, file, await policyToWrite(file, read), Buffer.from(content, "utf-8"));
		note = keepOnceWritten?.();
	};

	let read: Buffer | undefined;
	return {
		finish: async (running) => {
			const result = await running.catch((error: unknown) => {
				throw refusal ?? error;
			});
			return note === undefined ? result : { ...result, content: [...result.content, { type: "text", text: note }] };
		},
		edit: {
			access: async (path) => {
				await inSandbox("access-read", await fileAt(path), unescalated());
			},
			readFile: async (path) => {
				read = await inSandbox("read", await fileAt(path), unescalated());
				return read;
			},
			writeFile: async (path, content) => writeTo("write", await fileAt(path), content, read),
		},
		write: {
			mkdir: async () => {},
			writeFile: async (path, content) => writeTo("create", await fileAt(path), content),
		},
	};
}

function withWrite(access: "sandbox" | SpecificAccess, path: string): SpecificAccess {
	if (access === "sandbox") return { network: false, write: [path], read: [] };
	return { ...access, write: [...access.write, path] };
}

/**
 * What a sandbox must open for writing so that a file that does not exist can be made in it. Seatbelt can name
 * the first missing path on the way to the file. Bubblewrap opens only what exists, so it gets the folder above
 * that path. The helper makes nothing but the file and the folders on the way to it.
 */
function openedToCreate(target: string): string {
	let missing = target;
	while (!existsSync(dirname(missing))) missing = dirname(missing);
	return process.platform === "darwin" ? missing : dirname(missing);
}
