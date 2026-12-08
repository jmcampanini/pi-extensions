import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, expect, it } from "vitest";
import { helperProgram } from "./helper.ts";

it("leaves a file as it was when the write is stopped before all of the new content has come", async () => {
	const folder = mkdtempSync(join(tmpdir(), "sandbox-helper-"));
	try {
		const target = join(folder, "notes.txt");
		writeFileSync(target, "old\n");
		const [program, ...args] = helperProgram("write", target);

		const helper = spawn(program!, args, { stdio: ["pipe", "ignore", "ignore"], env: { BUN_BE_BUN: "1" } });
		helper.stdin.write("half of the new");
		await sleep(500);
		helper.kill("SIGKILL");
		await once(helper, "close");

		expect(readFileSync(target, "utf8")).toBe("old\n");
	} finally {
		rmSync(folder, { recursive: true, force: true });
	}
});

const folders: string[] = [];
afterEach(() => {
	for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

/** A new folder by its real path, which is how the helper is given every file it writes. */
function scratch(): string {
	const folder = realpathSync(mkdtempSync(join(tmpdir(), "sandbox-helper-")));
	folders.push(folder);
	return folder;
}

/**
 * Starts the helper outside any sandbox. It waits for its content, which `go` gives it, and `done` resolves to
 * what it reported, or to nothing when it did its work.
 */
function start(
	operation: "write" | "create",
	path: string,
): { go(content: string): void; done: Promise<string | undefined> } {
	const [program, ...args] = helperProgram(operation, path);
	const helper = spawn(program!, args, { cwd: "/", stdio: ["pipe", "ignore", "pipe"], env: { BUN_BE_BUN: "1" } });
	const said: Buffer[] = [];
	helper.stderr.on("data", (part: Buffer) => said.push(part));
	const done = once(helper, "close").then(([code]) => (code === 0 ? undefined : Buffer.concat(said).toString("utf8")));
	return { go: (content) => helper.stdin.end(content), done };
}

function run(operation: "write" | "create", path: string, content: string): Promise<string | undefined> {
	const helper = start(operation, path);
	helper.go(content);
	return helper.done;
}

it("makes every file when several are written at once into folders none of them found there", async () => {
	const folder = scratch();
	// Each helper looks for the folders only once its content has come. Started first and given their content
	// together, they look at the same moment, so several find a folder missing that another makes before them.
	const files = Array.from({ length: 48 }, (_, index) => join(folder, `shared-${index % 4}/a/b/c`, `${index}.txt`));
	const helpers = files.map((file) => start("create", file));
	await sleep(1000);
	for (const helper of helpers) helper.go("made\n");

	const reported = await Promise.all(helpers.map((helper) => helper.done));

	expect(reported).toEqual(files.map(() => undefined));
	expect(files.map((file) => readFileSync(file, "utf8"))).toEqual(files.map(() => "made\n"));
});

it("names the whole path in a failure, also where the path holds what a replacement would read as a pattern", async () => {
	const folder = join(scratch(), "a$$b$&c");
	mkdirSync(folder);

	const reported = await run("write", folder, "new\n");

	expect(JSON.parse(reported ?? "{}")).toMatchObject({ code: "EISDIR" });
	expect(reported).toContain(`'${folder}'`);
});
