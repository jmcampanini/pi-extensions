/** A child declares exactly the parent's active tools, minus this extension's own tool. */
export function childToolNames(parentActiveTools: readonly string[]): string[] {
	return parentActiveTools.filter((name) => name !== "subagent");
}

export interface ChildTrustInput {
	/** The directory the child was asked to work in, before any worktree is created from it. */
	childCwd: string;
	parentCwd: string;
	parentTrusted: boolean;
	/** Pi's persisted decision for a directory or its nearest trusted ancestor. */
	storedDecision: (cwd: string) => boolean | null;
	/** Whether the directory has project-local resources that only run when trusted. */
	requiresTrust: (cwd: string) => boolean;
}

/**
 * A child inside the parent's project inherits the parent's trust. Anywhere else follows the
 * user's stored decision, and is trusted only when nothing there needs it. A worktree takes the
 * trust of the directory it was created from.
 */
export function resolveChildTrust(input: ChildTrustInput): boolean {
	if (isWithin(input.childCwd, input.parentCwd)) return input.parentTrusted;

	const stored = input.storedDecision(input.childCwd);
	if (stored !== null) return stored;
	return !input.requiresTrust(input.childCwd);
}

function isWithin(path: string, root: string): boolean {
	return path === root || path.startsWith(root.endsWith("/") ? root : `${root}/`);
}
