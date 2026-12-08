import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { expect, it } from "vitest";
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
