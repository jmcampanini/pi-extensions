import {
	accessSync,
	closeSync,
	constants,
	existsSync,
	fstatSync,
	lstatSync,
	openSync,
	readFileSync,
	statSync,
} from "node:fs";
import { dirname } from "node:path";
import { isRecord, isStringArray, parseAccess } from "./access.ts";
import { type PathMode, type PathRule, type PinnedPath, pinPath, replaceableLink } from "./engine/policy.ts";
import type { Rule } from "./review/rules.ts";

/** A model as Pi names it, `provider/id` in settings. */
export interface ModelRef {
	provider: string;
	id: string;
}

export type StageSettings = { id: string; onError: "deny" | "pass"; contextOnly: boolean } & (
	| { type: "rules"; rules: Rule[] }
	| { type: "sandbox-by-default" }
	| { type: "human" }
	| {
			type: "model";
			model: ModelRef;
			/** Instruction files the reviewer trusts. */
			files: string[];
			/** Rules of the user's own that the reviewer follows. */
			content: string[];
	  }
);

export type ModelStageSettings = StageSettings & { type: "model" };

/** The instruction file a model stage reads unless its `files` say otherwise. Many folders have none, which is fine. */
export const DEFAULT_INSTRUCTION_FILE = "AGENTS.md";

/** Settings that only one stage type takes. */
const OWN_SETTINGS: Record<string, StageSettings["type"]> = {
	rules: "rules",
	model: "model",
	files: "model",
	content: "model",
};

export interface SandboxSettings {
	/** Whether a sandboxed command reaches the network without asking. */
	network: boolean;
	/** What a sandboxed command may do with each path the defaults and the user name. One rule to a path, each absolute. */
	paths: PathRule[];
	/** The same rules as they were written, for showing to the user. A default the user's own entry replaces is left out. */
	entries: PathEntry[];
	/** Every path these settings name, with the place it led to when they were read. */
	pins: PinnedPath[];
	/** The review pipeline, in order. */
	stages: StageSettings[];
}

/** One `paths` entry as it was written. */
export interface PathEntry {
	spelling: string;
	mode: PathMode;
	builtIn: boolean;
	/** Where the entry leads, or the variable it names that is not set, in which case the entry does nothing. */
	target: { path: string } | { unset: string };
}

export const DEFAULT_STAGES: StageSettings[] = [
	{ id: "sandbox-by-default", type: "sandbox-by-default", onError: "deny", contextOnly: false },
	{ id: "human", type: "human", onError: "deny", contextOnly: false },
];

/** The paths a sandbox has rules for before the user adds any, as the settings would spell them. */
function defaultPaths(): Record<string, PathMode> {
	return {
		".": "write",
		"/tmp": "write",
		$TMPDIR: "write",
	};
}

/** Resolves a path the user wrote in the setting `at`, which must not lead through a link a command could replace. */
type Written = (path: string, at: string) => PathEntry["target"];

/** `path` with each `$NAME` and `${NAME}` replaced from `env`, or the first variable it names that is not set or is empty. */
function expandVariables(path: string, env: NodeJS.ProcessEnv): { path: string } | { unset: string } {
	let unset: string | undefined;
	const expanded = path.replace(/\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/g, (_, braced: string, bare: string) => {
		const name = braced ?? bare;
		const value = Object.hasOwn(env, name) ? env[name] : undefined;
		if (!value) unset ??= name;
		return value ?? "";
	});
	return unset === undefined ? { path: expanded } : { unset };
}

/**
 * Reads the `sandbox` key of Pi's merged settings. A missing field keeps its default. A field that is present
 * and wrong throws, because a rule that is silently dropped or widened changes what runs without a sandbox.
 */
export function readSandboxSettings(
	settings: Record<string, unknown>,
	where: { cwd: string; home: string },
	env: NodeJS.ProcessEnv = process.env,
): SandboxSettings {
	const pins: PinnedPath[] = [];
	const pin: Pin = (path) => {
		const expanded = expandVariables(path, env);
		if ("unset" in expanded) return expanded;
		// Only a `~` the settings spell means the home folder. One that a variable's value starts with is a name.
		const tildeFromValue = !path.startsWith("~") && expanded.path.startsWith("~");
		const pinned = pinPath(tildeFromValue ? `./${expanded.path}` : expanded.path, where);
		pins.push(pinned);
		return pinned;
	};
	const written: Written = (path, at) => {
		const pinned = pin(path);
		if ("unset" in pinned) return pinned;
		const link = replaceableLink(pinned.spelled);
		if (link !== undefined) {
			throw new Error(
				`${at} leads through the link ${link}, which a command could point somewhere else to move this access; ${
					pinned.path === pinned.spelled ? "write the path without the link" : `name ${pinned.path} instead`
				}`,
			);
		}
		return { path: pinned.path };
	};

	const section =
		settings.sandbox === undefined
			? {}
			: object(settings.sandbox, "sandbox", ["enabled", "network", "paths", "stages"]);
	if (section.enabled !== undefined) boolean(section.enabled, "sandbox.enabled");
	const stages =
		section.stages === undefined
			? DEFAULT_STAGES
			: array(section.stages, "sandbox.stages").map((stage, index) => readStage(stage, index, written));

	if (stages.length === 0)
		throw new Error("sandbox.stages is empty, so nothing could ever be approved; list at least one stage");
	const duplicate = stages.find((stage, index) => stages.findIndex((other) => other.id === stage.id) !== index);
	if (duplicate) throw new Error(`sandbox.stages has two stages with the id "${duplicate.id}"`);

	const entries = readPaths(section.paths, pin, written);
	const modes = new Map<string, PathMode>();
	for (const { mode, target } of entries) if ("path" in target) modes.set(target.path, mode);
	return {
		network: optional(section.network, "sandbox.network", boolean) ?? false,
		paths: [...modes].map(([path, mode]) => ({ path, mode })),
		entries,
		pins,
		stages,
	};
}

/** Pins a path as written, unless it names a variable that is not set. */
type Pin = (path: string) => PinnedPath | { unset: string };

/**
 * The default entries, then the user's. Pi has already merged the project's `paths` into the global ones key by
 * key, so one path spelled two ways with different access can only be reported, never ordered. Nobody can respell
 * a default, so a default that leads through a replaceable link holds only once the user names the place it
 * leads to.
 */
function readPaths(raw: unknown, pin: Pin, written: Written): PathEntry[] {
	if (raw !== undefined && !isRecord(raw)) throw new Error("sandbox.paths must be an object");

	const own: PathEntry[] = [];
	const spelled = new Map<string, { spelling: string; mode: PathMode }>();
	for (const [spelling, mode] of Object.entries(raw ?? {})) {
		const at = `sandbox.paths[${JSON.stringify(spelling)}]`;
		if (mode !== "write" && mode !== "read" && mode !== "deny") {
			throw new Error(`${at} must be "write", "read", or "deny", and it is ${JSON.stringify(mode)}`);
		}
		const target = written(spelling, at);
		own.push({ spelling, mode, builtIn: false, target });
		if ("unset" in target) continue;
		const { path } = target;
		const other = spelled.get(path);
		if (other !== undefined && other.mode !== mode) {
			throw new Error(
				`sandbox.paths[${JSON.stringify(other.spelling)}] and ${at} are both ${path}, with different access; keep one`,
			);
		}
		spelled.set(path, { spelling, mode });
	}

	const defaults: PathEntry[] = [];
	for (const [spelling, mode] of Object.entries(defaultPaths())) {
		const pinned = pin(spelling);
		if ("unset" in pinned) {
			defaults.push({ spelling, mode, builtIn: true, target: pinned });
			continue;
		}
		if (spelled.has(pinned.path)) continue;
		const link = replaceableLink(pinned.spelled);
		if (link !== undefined) {
			const broken = replaceableLink(pinned.path);
			if (broken !== undefined) {
				throw new Error(
					`the built-in entry for ${spelling} leads through the link ${broken}, which points at nothing; repair the link or remove it`,
				);
			}
			throw new Error(
				`the built-in entry for ${spelling} leads through the link ${link}, which a command could point somewhere else; add an entry for ${pinned.path} to sandbox.paths to say that this is the place it means`,
			);
		}
		defaults.push({ spelling, mode, builtIn: true, target: { path: pinned.path } });
	}
	return [...defaults, ...own];
}

/**
 * Whether the settings leave the sandbox on. Only `"enabled": false` switches it off, so a misspelled key or a
 * value of another kind leaves it on, where `readSandboxSettings` reports it.
 */
export function sandboxEnabled(settings: Record<string, unknown>): boolean {
	return !(isRecord(settings.sandbox) && settings.sandbox.enabled === false);
}

/**
 * Why Pi loaded nothing from one of its settings files, when that is so. Pi warns once at startup and goes on
 * without the file, which drops the file's deny rules along with everything else in it.
 */
export function settingsFileProblem(paths: readonly string[]): string | undefined {
	for (const path of paths) {
		const why = whyPiSkips(path);
		if (why !== undefined) return `Pi cannot load ${path}, so it uses nothing in it (${why})`;
	}
	return undefined;
}

function whyPiSkips(path: string): string | undefined {
	if (!existsSync(path)) return undefined;
	try {
		// Pi locks a settings file before it reads it. The lock is a folder Pi makes next to the file, so their
		// folder must be writable, and nothing but a folder may already have the lock's name.
		accessSync(dirname(path), constants.W_OK);
		const lock = lstatSync(`${path}.lock`, { throwIfNoEntry: false });
		if (lock !== undefined && !lock.isDirectory()) return `${path}.lock is in the way of Pi's lock`;

		const text = readWithoutWaiting(path);
		if (text === "") return undefined;
		const parsed: unknown = JSON.parse(text.replace(/^\uFEFF/, ""));
		return typeof parsed === "object" && parsed !== null ? undefined : "it does not hold a JSON object";
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
}

/** Reads a file as Pi would, but without waiting on a pipe nobody writes to. */
function readWithoutWaiting(path: string): string {
	const descriptor = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
	try {
		const kind = fstatSync(descriptor);
		if (kind.isFile()) return readFileSync(descriptor, "utf8");
		// A settings file linked to /dev/null is switched off, and Pi reads it as empty.
		if (kind.isCharacterDevice() && kind.rdev === statSync("/dev/null").rdev) return "";
		throw new Error("it is not a regular file");
	} finally {
		closeSync(descriptor);
	}
}

function readStage(raw: unknown, index: number, written: Written): StageSettings {
	const at = `sandbox.stages[${index}]`;
	const stage = object(raw, at, ["id", "type", "onError", "contextOnly", ...Object.keys(OWN_SETTINGS)]);

	const id = stage.id;
	if (typeof id !== "string" || id.length === 0) throw new Error(`${at}.id must be a non-empty string`);
	const onError = stage.onError === undefined ? "deny" : stage.onError;
	if (onError !== "deny" && onError !== "pass") throw new Error(`${at}.onError must be "deny" or "pass"`);
	const common: Pick<StageSettings, "id" | "onError" | "contextOnly"> = {
		id,
		onError,
		contextOnly: optional(stage.contextOnly, `${at}.contextOnly`, boolean) ?? false,
	};

	for (const [key, owner] of Object.entries(OWN_SETTINGS)) {
		if (stage.type !== owner && stage[key] !== undefined) {
			throw new Error(`${at}.${key} belongs only on a "${owner}" stage`);
		}
	}
	switch (stage.type) {
		case "rules":
			return {
				...common,
				type: "rules",
				rules: array(stage.rules === undefined ? [] : stage.rules, `${at}.rules`).map((rule, n) =>
					readRule(rule, `${at}.rules[${n}]`, written),
				),
			};
		case "sandbox-by-default":
		case "human":
			return { ...common, type: stage.type };
		case "model":
			return {
				...common,
				type: "model",
				model: readModel(stage.model, `${at}.model`),
				files: optional(stage.files, `${at}.files`, strings) ?? [DEFAULT_INSTRUCTION_FILE],
				content: optional(stage.content, `${at}.content`, strings) ?? [],
			};
		default:
			throw new Error(`${at}.type must be "rules", "sandbox-by-default", "human", or "model"`);
	}
}

/** A model id may hold slashes of its own, so the provider ends at the first one. */
function readModel(raw: unknown, at: string): ModelRef {
	const [provider, ...rest] = typeof raw === "string" ? raw.split("/") : [];
	const id = rest.join("/");
	if (!provider || id === "") {
		throw new Error(`${at} must name the model that reviews, written provider/id, such as "openai/codex-auto-review"`);
	}
	return { provider, id };
}

function readRule(raw: unknown, at: string, written: Written): Rule {
	const rule = object(raw, at, ["words", "outcome", "access", "reason"]);

	const words = rule.words;
	if (!isStringArray(words) || words.length === 0) throw new Error(`${at}.words must be a non-empty array of strings`);
	if (rule.outcome !== "approve" && rule.outcome !== "deny" && rule.outcome !== "helper") {
		throw new Error(`${at}.outcome must be "approve", "deny", or "helper"`);
	}
	if (rule.outcome !== "approve" && rule.access !== undefined)
		throw new Error(`${at}.access belongs only on an "approve" rule`);
	if (rule.outcome !== "deny" && rule.reason !== undefined)
		throw new Error(`${at}.reason belongs only on a "deny" rule`);

	switch (rule.outcome) {
		case "approve": {
			const access = rule.access === undefined ? "full" : parseAccess(rule.access);
			if (access === undefined) {
				throw new Error(`${at}.access must be "sandbox", "full", or an object with network, write, and read`);
			}
			if (typeof access === "string") return { words, outcome: "approve", access };
			const pinned = (path: string): string[] => {
				const target = written(path, `${at}.access`);
				return "path" in target ? [target.path] : [];
			};
			return {
				words,
				outcome: "approve",
				access: { ...access, write: access.write.flatMap(pinned), read: access.read.flatMap(pinned) },
			};
		}
		case "deny": {
			const reason = optional(rule.reason, `${at}.reason`, string);
			return reason === undefined ? { words, outcome: "deny" } : { words, outcome: "deny", reason };
		}
		case "helper":
			return { words, outcome: "helper" };
	}
}

function object(raw: unknown, at: string, known: readonly string[]): Record<string, unknown> {
	if (!isRecord(raw)) throw new Error(`${at} must be an object`);

	const unknown = Object.keys(raw).find((key) => !known.includes(key));
	if (unknown !== undefined)
		throw new Error(`${at}.${unknown} is not a setting; the settings here are ${known.join(", ")}`);
	return raw;
}

function array(raw: unknown, at: string): unknown[] {
	if (!Array.isArray(raw)) throw new Error(`${at} must be an array`);
	return raw;
}

function optional<T>(raw: unknown, at: string, read: (raw: unknown, at: string) => T): T | undefined {
	return raw === undefined ? undefined : read(raw, at);
}

function boolean(raw: unknown, at: string): boolean {
	if (typeof raw !== "boolean") {
		throw new Error(`${at} must be true or false${typeof raw === "string" ? ", written without quotes" : ""}`);
	}
	return raw;
}

function strings(raw: unknown, at: string): string[] {
	if (!isStringArray(raw)) throw new Error(`${at} must be an array of strings`);
	return raw;
}

function string(raw: unknown, at: string): string {
	if (typeof raw !== "string") throw new Error(`${at} must be a string`);
	return raw;
}
