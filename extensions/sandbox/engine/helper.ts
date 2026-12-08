import { type ChildProcess, spawn } from "node:child_process";
import type { Launch } from "./engine.ts";
import { RUNTIME } from "./engine.ts";

/**
 * One thing the helper does to one path. `resolve` puts out the file the path leads to. `write` and `create`
 * take the new content on their input, and `create` first makes the folders on the way to the file. Both are
 * given the file as `resolve` put it out, with no link on the way. `head` and `read` put out bytes of the file.
 */
export type FileOperation = "resolve" | "access-read" | "head" | "read" | "write" | "create";

/** More links than any real path chains together, so a loop of links ends the walk. */
const MOST_LINKS = 40;

/** How many bytes `head` gives: what Pi reads of a file to tell whether it is an image. */
export const HEAD_BYTES = 4100;

/**
 * The helper's whole program. It is handed over as text and never read from a file, because a file in a project
 * being worked on is one a sandboxed command could rewrite.
 *
 * `resolve` follows a path the way the filesystem does, from inside the sandbox, so what the sandbox hides is
 * not there to follow. It asks the filesystem about the path before it asks for its real name, because macOS
 * gives a real name to a path that uses a file as a folder. What does not exist yet keeps its name under the
 * folder that does, and a link to nothing leads to what writing through it would make. A name that is not
 * UTF-8 is refused, since as text it would name another file.
 *
 * The other operations do what Pi's own file operations do. Like Pi, the helper reads a regular file up to the
 * size it had when opened, so a file that keeps growing still ends. Unlike Pi, it writes through no link, since
 * it is given a file that `resolve` found, and a link put on the way since is refused. It goes to the file's
 * folder one name at a time, making each its working directory once it has seen that the name is a folder and
 * that the folder it then stands in is that one. The file is opened by its own name from there, so a link put
 * on the way afterwards does not move the write. A folder on the way that is itself moved takes the write with
 * it, which gives whoever moved it nothing: moving a folder into a place takes the right to write there. It
 * empties a file only once all of the new content has come.
 */
const SCRIPT = `
const fs = require("node:fs");
const { basename, dirname, join } = require("node:path");
const [operation, path] = process.argv.slice(-2);
const input = () =>
	new Promise((resolve, reject) => {
		const parts = [];
		process.stdin.on("data", (part) => parts.push(part)).on("end", () => resolve(Buffer.concat(parts))).on("error", reject);
	});
const failure = (code, text, at) => Object.assign(new Error(code + ": " + text + ", open '" + at + "'"), { code });
const text = (bytes, of) => {
	const decoded = bytes.toString("utf8");
	if (!Buffer.from(decoded, "utf8").equals(bytes)) throw failure("EILSEQ", "a name on the way is not valid UTF-8", of);
	return decoded;
};
const fileAt = (path, followed) => {
	try {
		fs.statSync(path);
		return text(fs.realpathSync.native(path, "buffer"), path);
	} catch (error) {
		if (error.code !== "ENOENT") throw error;
	}
	const name = basename(path);
	if (name === "." || name === ".." || path.endsWith("/")) throw failure("ENOENT", "no such file or directory", path);
	let link;
	try {
		link = fs.readlinkSync(path, "buffer");
	} catch {}
	if (link === undefined) return join(fileAt(dirname(path), followed), name);
	if (followed === ${MOST_LINKS}) throw failure("ELOOP", "too many symbolic links encountered", path);
	const target = text(link, path);
	return fileAt(target.startsWith("/") ? target : dirname(path) + "/" + target, followed + 1);
};
const named = (whole, name, action) => {
	try {
		return action();
	} catch (error) {
		if (typeof error.message === "string") error.message = error.message.replace("'" + name + "'", () => "'" + whole + "'");
		throw error;
	}
};
const enter = (folder, make, file) => {
	const moved = () =>
		Object.assign(
			new Error("ELOOP: a link now stands on the way to " + file + ", where none did when the path was checked, so nothing was written. Check where the path leads now before writing again."),
			{ code: "ELOOP" },
		);
	process.chdir("/");
	let whole = "";
	for (const name of folder.split("/")) {
		if (name === "") continue;
		whole += "/" + name;
		named(whole, name, () => {
			let found = fs.lstatSync(name, { throwIfNoEntry: false });
			if (found === undefined && make) {
				try {
					fs.mkdirSync(name);
				} catch (error) {
					if (error.code !== "EEXIST") throw error;
				}
				found = fs.lstatSync(name);
			}
			if (found === undefined) throw failure("ENOENT", "no such file or directory", file);
			if (found.isSymbolicLink()) throw moved();
			if (!found.isDirectory()) throw failure("ENOTDIR", "not a directory", file);
			process.chdir(name);
			const here = fs.statSync(".");
			if (here.dev !== found.dev || here.ino !== found.ino) throw moved();
		});
	}
};
const run = async () => {
	if (operation === "resolve") process.stdout.write(fileAt(path, 0));
	if (operation === "access-read") fs.accessSync(path, fs.constants.R_OK);
	if (operation === "write" || operation === "create") {
		const content = await input();
		enter(dirname(path), operation === "create", path);
		const { O_WRONLY, O_CREAT, O_TRUNC, O_NOFOLLOW } = fs.constants;
		const name = basename(path);
		const descriptor = named(path, name, () => fs.openSync(name, O_WRONLY | O_CREAT | O_TRUNC | O_NOFOLLOW, 0o666));
		fs.writeFileSync(descriptor, content);
		fs.closeSync(descriptor);
	}
	if (operation === "head") {
		const descriptor = fs.openSync(path, "r");
		const buffer = Buffer.alloc(${HEAD_BYTES});
		process.stdout.write(buffer.subarray(0, fs.readSync(descriptor, buffer, 0, buffer.length, 0)));
	}
	if (operation === "read") {
		const descriptor = fs.openSync(path, "r");
		const stats = fs.fstatSync(descriptor);
		const end = stats.isFile() && stats.size > 0 ? { end: stats.size - 1 } : {};
		await new Promise((resolve, reject) => {
			fs.createReadStream(null, { fd: descriptor, ...end }).on("error", reject).on("end", resolve).pipe(process.stdout);
		});
	}
};
run().catch((error) => {
	process.stderr.write(JSON.stringify({ code: error.code, message: error.message }));
	process.exitCode = 1;
});
`;

/** The program that does `operation` to `path`, to start inside a sandbox. */
export function helperProgram(operation: FileOperation, path: string): string[] {
	return [RUNTIME, "-e", SCRIPT, operation, path];
}

interface Running {
	child: ChildProcess;
	/** Settles once the helper has ended and its output is read: resolves when it did its work, and rejects with its error otherwise. */
	done: Promise<void>;
}

/**
 * Starts a helper. Pi's standalone program runs a script only when `BUN_BE_BUN` is set, and Node ignores it.
 * Nothing else of Pi's environment reaches the helper, since a variable can make the runtime load other code
 * first, and what that code prints would pass for the file. Cancelling `signal` kills the helper, and `done`
 * then rejects.
 */
function start(launch: Launch, signal: AbortSignal | undefined): Running {
	const child = spawn(launch.file, launch.args, {
		cwd: "/",
		env: { BUN_BE_BUN: "1" },
		stdio: ["pipe", "pipe", "pipe", ...launch.inputs.map(() => "pipe" as const)],
		killSignal: "SIGKILL",
		...(signal === undefined ? {} : { signal }),
	});
	launch.inputs.forEach((input, index) => {
		const pipe = child.stdio[3 + index];
		if (pipe && "end" in pipe) pipe.on("error", () => {}).end(input);
	});
	child.stdin?.on("error", () => {});

	const said: Buffer[] = [];
	child.stderr?.on("data", (part: Buffer) => said.push(part));
	const done = new Promise<void>((resolve, reject) => {
		child.once("error", reject);
		child.once("close", (code) => {
			if (code === 0) resolve();
			else reject(failure(Buffer.concat(said).toString("utf8")));
		});
	}).finally(() => launch.cleanUp());
	done.catch(() => {});
	return { child, done };
}

/**
 * A file operation that the helper ran and that failed at the file. An error of any other kind means the helper
 * never got to the file: the sandbox or the runtime did not start, or the call was cancelled.
 */
export class FileFailure extends Error {}

/** The error the helper reported, with its code, as Pi's own file operation would have thrown it. */
function failure(said: string): Error {
	try {
		const { code, message } = JSON.parse(said) as { code?: unknown; message?: unknown };
		if (typeof message === "string") {
			return Object.assign(new FileFailure(message), typeof code === "string" ? { code } : {});
		}
	} catch {
		// Not the helper's own report, so the sandbox or the runtime failed before the helper ran.
	}
	return new Error(`The sandbox could not run the file operation. ${said.trim() || "It ended with no message."}`);
}

/** Runs a helper to its end, giving it `input`, and resolves to what it put out. */
export async function runHelper(launch: Launch, input?: Buffer, signal?: AbortSignal): Promise<Buffer> {
	const { child, done } = start(launch, signal);
	const out: Buffer[] = [];
	child.stdout?.on("data", (part: Buffer) => out.push(part));
	child.stdin?.end(input);
	await done;
	return Buffer.concat(out);
}

/** Runs a helper and gives what it puts out as it comes. Leaving the loop early stops the helper. */
export async function* streamHelper(launch: Launch, signal?: AbortSignal): AsyncGenerator<Uint8Array> {
	const { child, done } = start(launch, signal);
	child.stdin?.end();
	try {
		for await (const part of child.stdout ?? []) yield part as Uint8Array;
		await done;
	} finally {
		child.kill("SIGKILL");
	}
}
