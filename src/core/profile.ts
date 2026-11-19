/** Loads a profile directory (see docs/profile-format.md). */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join, relative } from "node:path";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { Value } from "typebox/value";
import { Type, type Static } from "typebox";

const LaneManifest = Type.Object({
	id: Type.String({ pattern: "^[a-z0-9-]+$" }),
	title: Type.String(),
	file: Type.String(),
	summary: Type.String(),
	hint_paths: Type.Array(Type.String()),
});

const ProfileManifest = Type.Object({
	name: Type.String(),
	repo: Type.String(),
	remote_url: Type.String(),
	default_branch: Type.String(),
	lanes: Type.Array(LaneManifest),
	exclude_from_diff: Type.Array(Type.String()),
	path_aliases: Type.Optional(Type.Record(Type.String(), Type.String())),
});

export interface Lane extends Static<typeof LaneManifest> {
	brief: string;
}

export interface MaintainerNote {
	file: string;
	title: string;
	paths: string[];
	/** Identifiers that pull the note in when a changed line mentions one, wherever the file is. */
	symbols: string[];
	body: string;
}

export interface Profile {
	dir: string;
	name: string;
	repo: string;
	remoteUrl: string;
	defaultBranch: string;
	core: string;
	falsePositives: string;
	hygiene: string;
	hygieneChecks: string[];
	lanes: Lane[];
	maintainers: MaintainerNote[];
	excludeFromDiff: string[];
	/** Old path prefix → current one, so globs written for today's layout match older revisions. */
	pathAliases: Record<string, string>;
	fingerprint: string;
}

/** The engine's own prompts are part of what a benchmark run measures. */
export const ENGINE_PROMPTS_DIR = join(import.meta.dir, "prompts");

function walk(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
		e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)],
	);
}

export function fingerprint(dirs: string[]): string {
	const hash = createHash("sha256");
	for (const dir of dirs) {
		for (const file of walk(dir).sort()) {
			hash.update(relative(dir, file).replaceAll("\\", "/"));
			hash.update("\0");
			hash.update(readFileSync(file, "utf8").replaceAll("\r\n", "\n"));
			hash.update("\0");
		}
	}
	return hash.digest("hex").slice(0, 16);
}

function read(dir: string, file: string): string {
	const path = join(dir, file);
	if (!existsSync(path)) throw new Error(`profile file missing: ${path}`);
	return readFileSync(path, "utf8").replaceAll("\r\n", "\n").trim();
}

export function hygieneCheckIds(hygiene: string): string[] {
	return [...hygiene.matchAll(/^## +([a-z0-9-]+)\s*$/gm)].map((m) => m[1]!);
}

export function loadProfile(dir: string): Profile {
	const raw = JSON.parse(read(dir, "profile.json"));
	if (!Value.Check(ProfileManifest, raw)) {
		const errors = [...Value.Errors(ProfileManifest, raw)].slice(0, 5).map((e) => `${e.instancePath} ${e.message}`);
		throw new Error(`invalid profile.json in ${dir}: ${errors.join("; ")}`);
	}
	const manifest = raw as Static<typeof ProfileManifest>;
	const maintainersDir = join(dir, "maintainers");
	const maintainers: MaintainerNote[] = existsSync(maintainersDir)
		? readdirSync(maintainersDir)
				.filter((f) => f.endsWith(".md"))
				.sort()
				.map((f) => {
					const { frontmatter, body } = parseFrontmatter<{ title?: string; paths?: string[]; symbols?: string[] }>(
						read(maintainersDir, f),
					);
					return {
						file: f,
						title: frontmatter.title ?? basename(f, ".md"),
						paths: frontmatter.paths ?? [],
						symbols: frontmatter.symbols ?? [],
						body: body.trim(),
					};
				})
		: [];
	const hygiene = read(dir, "hygiene.md");
	return {
		dir,
		name: manifest.name,
		repo: manifest.repo,
		remoteUrl: manifest.remote_url,
		defaultBranch: manifest.default_branch,
		core: read(dir, "core.md"),
		falsePositives: read(dir, "false-positives.md"),
		hygiene,
		hygieneChecks: hygieneCheckIds(hygiene),
		lanes: manifest.lanes.map((l) => ({ ...l, brief: read(dir, l.file) })),
		maintainers,
		excludeFromDiff: manifest.exclude_from_diff,
		pathAliases: manifest.path_aliases ?? {},
		fingerprint: fingerprint([dir, ENGINE_PROMPTS_DIR]),
	};
}

export function matchesAny(globs: string[], file: string): boolean {
	return globs.some((g) => new Bun.Glob(g).match(file));
}

/** A file path in the current layout: the first matching alias prefix is rewritten. */
export function canonicalPath(profile: Pick<Profile, "pathAliases">, file: string): string {
	for (const [from, to] of Object.entries(profile.pathAliases)) if (file.startsWith(from)) return to + file.slice(from.length);
	return file;
}

/** Whether a changed file matches a profile glob, in its own layout or the current one. */
export function matchesProfileGlobs(profile: Pick<Profile, "pathAliases">, globs: string[], file: string): boolean {
	return matchesAny(globs, file) || matchesAny(globs, canonicalPath(profile, file));
}

/** The added and removed lines of a unified diff, without the +/- markers. */
export function changedLines(diff: string): string {
	return diff
		.split("\n")
		.filter((l) => (l.startsWith("+") || l.startsWith("-")) && !l.startsWith("+++") && !l.startsWith("---"))
		.map((l) => l.slice(1))
		.join("\n");
}

function escapeRegExp(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Maintainer notes whose paths match a changed file, or whose symbols appear on a changed line. */
export function notesFor(profile: Profile, files: string[], diff = ""): MaintainerNote[] {
	const lines = changedLines(diff);
	return profile.maintainers.filter(
		(n) =>
			files.some((f) => matchesProfileGlobs(profile, n.paths, f)) ||
			n.symbols.some((s) => new RegExp(`\\b${escapeRegExp(s)}\\b`).test(lines)),
	);
}
