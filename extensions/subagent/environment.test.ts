import { describe, expect, it } from "vitest";
import { resolveChildTrust } from "./environment.ts";

describe("resolveChildTrust", () => {
	const base = { parentCwd: "/code/app", parentTrusted: true, storedDecision: () => null, requiresTrust: () => true };

	it("inherits the parent's trust inside the parent's project", () => {
		expect(resolveChildTrust({ ...base, childCwd: "/code/app/src" })).toBe(true);
		expect(resolveChildTrust({ ...base, childCwd: "/code/app", parentTrusted: false })).toBe(false);
		expect(resolveChildTrust({ ...base, childCwd: "/code/app-other" })).toBe(false);
	});

	it("follows the stored decision elsewhere, and trusts only when nothing there needs trust", () => {
		expect(resolveChildTrust({ ...base, childCwd: "/other", storedDecision: () => true })).toBe(true);
		expect(
			resolveChildTrust({ ...base, childCwd: "/other", storedDecision: () => false, requiresTrust: () => false }),
		).toBe(false);
		expect(resolveChildTrust({ ...base, childCwd: "/other", requiresTrust: () => false })).toBe(true);
		expect(resolveChildTrust({ ...base, childCwd: "/other" })).toBe(false);
	});
});
