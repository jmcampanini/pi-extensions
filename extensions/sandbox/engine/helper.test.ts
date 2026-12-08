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
 * Runs the helper outside any sandbox, with `preload` loaded first when given, and resolves to what it reported,
 * or to nothing when it did its work.
 */
async function run(
	operation: "write" | "create",
	path: string,
	content: string,
	preload?: string,
): Promise<string | undefined> {
	const [program, ...args] = helperProgram(operation, path);
	const helper = spawn(program!, [...(preload === undefined ? [] : ["--require", preload]), ...args], {
		cwd: "/",
		stdio: ["pipe", "ignore", "pipe"],
		env: { BUN_BE_BUN: "1" },
	});
	const said: Buffer[] = [];
	helper.stderr.on("data", (part: Buffer) => said.push(part));
	helper.stdin.end(content);
	const [code] = (await once(helper, "close")) as [number];
	return code === 0 ? undefined : Buffer.concat(said).toString("utf8");
}

it("makes the file when another write makes a missing folder on the way between looking for it and making it", async () => {
	const folder = scratch();
	const file = join(folder, "shared/deep/notes.txt");
	// Stands in for the other write: the first time the helper finds `shared` missing, the folder is made before
	// the helper goes on to make it.
	const preload = join(folder, "other-write.cjs");
	writeFileSync(
		preload,
		`const fs = require("node:fs");
const lstatSync = fs.lstatSync;
let made = false;
fs.lstatSync = (name, options) => {
	const found = lstatSync(name, options);
	if (found === undefined && name === "shared" && !made) {
		made = true;
		fs.mkdirSync(name);
	}
	return found;
};
`,
	);

	const reported = await run("create", file, "made\n", preload);

	expect(reported).toBeUndefined();
	expect(readFileSync(file, "utf8")).toBe("made\n");
});

it("names the whole path in a failure, also where the path holds what a replacement would read as a pattern", async () => {
	const folder = join(scratch(), "a$$b$&c");
	mkdirSync(folder);

	const reported = await run("write", folder, "new\n");

	expect(JSON.parse(reported ?? "{}")).toMatchObject({ code: "EISDIR" });
	expect(reported).toContain(`'${folder}'`);
});
