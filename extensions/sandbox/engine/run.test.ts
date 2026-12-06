import { describe, expect, it } from "vitest";
import type { Launch } from "./engine.ts";
import { run } from "./run.ts";

const sh = (script: string): Launch => ({ file: "sh", args: ["-c", script], inputs: [], cleanUp: () => {} });
const collect = () => {
	const chunks: Buffer[] = [];
	return { onData: (data: Buffer) => chunks.push(data), text: () => Buffer.concat(chunks).toString() };
};

describe("run", () => {
	it("keeps the exit code of a program that ended, and cuts off what it left writing at the timeout", async () => {
		const output = collect();
		const started = Date.now();

		const result = await run(sh("(while true; do echo tick; sleep 0.05; done) & echo done; exit 7"), process.cwd(), {
			onData: output.onData,
			timeout: 1,
		});

		expect(result).toEqual({ exitCode: 7 });
		expect(Date.now() - started).toBeGreaterThanOrEqual(1000);
		expect(output.text()).toContain("done\n");
	});

	it("rejects with the timeout when the program itself is still running at the deadline", async () => {
		await expect(run(sh("sleep 30"), process.cwd(), { onData: () => {}, timeout: 1 })).rejects.toThrow("timeout:1");
	});
});
