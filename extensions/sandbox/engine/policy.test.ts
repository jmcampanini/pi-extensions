import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolvePolicy } from "./policy.ts";

const SETTINGS = { network: false, write: [".", "/tmp"], denyRead: ["~/.ssh", "~/.aws"] };

describe("resolvePolicy", () => {
	let root: string;
	let home: string;
	let cwd: string;

	beforeEach(() => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "sandbox-policy-")));
		home = join(root, "home");
		cwd = join(home, "project");
		mkdirSync(join(home, ".ssh"), { recursive: true });
		mkdirSync(cwd);
	});

	afterEach(() => {
		rmSync(root, { recursive: true });
	});

	it("turns the settings into absolute paths for the default sandbox", () => {
		expect(resolvePolicy(SETTINGS, "sandbox", { cwd, home })).toEqual({
			network: false,
			write: [cwd, realpathSync("/tmp")],
			denyRead: [join(home, ".ssh"), join(home, ".aws")],
			reopen: [],
			readOnly: [{ path: join(cwd, ".pi"), placeholder: "folder" }],
		});
	});

	it("adds what the access grants", () => {
		const policy = resolvePolicy(SETTINGS, { network: true, write: ["~/.npm", "out"], read: [] }, { cwd, home });

		expect(policy.network).toBe(true);
		expect(policy.write).toEqual([cwd, realpathSync("/tmp"), join(home, ".npm"), join(cwd, "out")]);
	});

	it("keeps the network on when settings turn it on", () => {
		expect(resolvePolicy({ ...SETTINGS, network: true }, "sandbox", { cwd, home }).network).toBe(true);
	});

	it("stops denying a path the access grants in whole", () => {
		expect(resolvePolicy(SETTINGS, { network: false, write: [], read: ["~/.ssh"] }, { cwd, home })).toMatchObject({
			denyRead: [join(home, ".aws")],
			reopen: [],
		});
		expect(resolvePolicy(SETTINGS, { network: false, write: ["~"], read: [] }, { cwd, home }).denyRead).toEqual([]);
	});

	it("reopens only the granted path inside a denied one", () => {
		const access = { network: false, write: ["~/.ssh/known_hosts"], read: ["~/.ssh/config"] };

		expect(resolvePolicy(SETTINGS, access, { cwd, home })).toMatchObject({
			denyRead: [join(home, ".ssh"), join(home, ".aws")],
			reopen: [
				{ path: join(home, ".ssh/known_hosts"), writable: true },
				{ path: join(home, ".ssh/config"), writable: false },
			],
		});
	});

	it("resolves symlinks so the sandbox sees the real path", () => {
		mkdirSync(join(root, "real-cache"));
		symlinkSync(join(root, "real-cache"), join(home, ".cache"));

		expect(
			resolvePolicy(SETTINGS, { network: false, write: ["~/.cache/new"], read: [] }, { cwd, home }).write,
		).toContain(join(root, "real-cache/new"));
	});

	it("makes a write grant inside a protected path read-only when it reopens a denied one", () => {
		const settings = { ...SETTINGS, denyRead: [".pi"] };

		expect(
			resolvePolicy(settings, { network: false, write: [".pi/settings.json"], read: [] }, { cwd, home }).reopen,
		).toEqual([{ path: join(cwd, ".pi/settings.json"), writable: false }]);
	});

	it("protects the hooks and config of a repository's own .git folder", () => {
		mkdirSync(join(cwd, ".git"));
		mkdirSync(join(cwd, "src"));

		const policy = resolvePolicy(SETTINGS, "sandbox", { cwd: join(cwd, "src"), home });

		expect(policy.write).toContain(join(cwd, ".git"));
		expect(policy.readOnly).toEqual([
			{ path: join(cwd, "src/.pi"), placeholder: "folder" },
			{ path: join(cwd, ".git/hooks"), placeholder: "folder" },
			{ path: join(cwd, ".git/config"), placeholder: "file" },
			{ path: join(cwd, ".git/config.worktree"), placeholder: "file" },
			{ path: join(cwd, ".git/worktrees"), placeholder: "folder" },
		]);
	});

	describe("in a linked worktree", () => {
		let shared: string;
		let own: string;

		const gitFolder = (path: string) => {
			mkdirSync(join(path, "objects"), { recursive: true });
			writeFileSync(join(path, "HEAD"), "ref: refs/heads/main\n");
		};
		const granted = () => resolvePolicy(SETTINGS, "sandbox", { cwd, home }).write;
		const NOTHING_EXTRA = () => [cwd, realpathSync("/tmp")];

		beforeEach(() => {
			shared = join(home, "main/.git");
			own = join(shared, "worktrees/feature");
			gitFolder(shared);
			mkdirSync(own, { recursive: true });
			writeFileSync(join(own, "gitdir"), `${join(cwd, ".git")}\n`);
			writeFileSync(join(cwd, ".git"), `gitdir: ${own}\n`);
		});

		it("makes the shared git folder writable, and protects its hooks, its configs, and the other worktrees' records", () => {
			const policy = resolvePolicy(SETTINGS, "sandbox", { cwd, home });

			expect(policy.write).toEqual([cwd, realpathSync("/tmp"), shared]);
			expect(policy.readOnly).toEqual([
				{ path: join(cwd, ".pi"), placeholder: "folder" },
				{ path: join(shared, "hooks"), placeholder: "folder" },
				{ path: join(shared, "config"), placeholder: "file" },
				{ path: join(shared, "config.worktree"), placeholder: "file" },
				{ path: join(shared, "worktrees"), placeholder: "folder", except: own },
				{ path: join(own, "config.worktree"), placeholder: "file" },
			]);
		});

		it("grants nothing when the .git file is repointed at a record that does not name this worktree back", () => {
			const other = join(shared, "worktrees/other");
			mkdirSync(other);
			writeFileSync(join(other, "gitdir"), "/somewhere/else/.git\n");
			writeFileSync(join(cwd, ".git"), `gitdir: ${other}\n`);

			expect(granted()).toEqual(NOTHING_EXTRA());
		});

		it("grants nothing when the .git file is repointed at a folder that is no worktree record", () => {
			writeFileSync(join(cwd, ".git"), `gitdir: ${home}\n`);

			expect(granted()).toEqual(NOTHING_EXTRA());
		});

		it("grants nothing for a record the project made of itself, which would open the folder two levels up", () => {
			const project = join(home, "worktrees/mine");
			mkdirSync(project, { recursive: true });
			writeFileSync(join(project, "gitdir"), `${join(project, ".git")}\n`);
			writeFileSync(join(project, ".git"), `gitdir: ${project}\n`);

			expect(resolvePolicy(SETTINGS, "sandbox", { cwd: project, home }).write).toEqual([project, realpathSync("/tmp")]);
		});

		it("does not read commondir, which a command could rewrite to widen the grant", () => {
			writeFileSync(join(own, "commondir"), "../../../..\n");

			expect(granted()).toEqual([cwd, realpathSync("/tmp"), shared]);
		});

		it("grants nothing, and does not wait, when the record's backlink is a pipe", () => {
			rmSync(join(own, "gitdir"));
			execFileSync("mkfifo", [join(own, "gitdir")]);

			expect(granted()).toEqual(NOTHING_EXTRA());
		});
	});

	it("grants nothing for a .git that is a symlink", () => {
		mkdirSync(join(home, "elsewhere"));
		symlinkSync(join(home, "elsewhere"), join(cwd, ".git"));

		expect(resolvePolicy(SETTINGS, "sandbox", { cwd, home }).write).toEqual([cwd, realpathSync("/tmp")]);
	});
});
