/**
 * Discovers a repository's own review documentation and agent skills from a
 * trusted git revision (the `base` commit by default, so an untrusted PR cannot
 * inject review instructions by modifying AGENTS.md or skills on `head`).
 */
import { createHash } from "node:crypto";
import { basename, dirname } from "node:path";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { gitRaw } from "./git.ts";
import { RepoView, type Side } from "./repo-view.ts";

/** Root guidance files auto-inlined when present at the trusted revision. */
const ROOT_DOC_CANDIDATES = [
	"AGENTS.md",
	"CLAUDE.md",
	"REVIEW.md",
	".github/copilot-instructions.md",
	".github/REVIEW.md",
];

/** Glob patterns for discovering agent skills inside a repository. */
const SKILL_PATH_PATTERNS = [
	/^\.agents\/skills\/([^/]+)\/SKILL\.md$/,
	/^\.claude\/skills\/([^/]+)\/SKILL\.md$/,
	/^skills\/([^/]+)\/SKILL\.md$/,
];

const MAX_DOC_CHARS = 20_000;
const MAX_TOTAL_DOC_CHARS = 50_000;

export interface RepoDoc {
	path: string;
	content: string;
	truncated: boolean;
}

export interface RepoSkill {
	name: string;
	description: string;
	path: string;
	dir: string;
	body: string;
	extraFiles: string[];
}

export interface RepoContext {
	trustSide: Side;
	docs: RepoDoc[];
	skills: RepoSkill[];
}

function trimmedString(value: unknown): string | undefined {
	return typeof value === "string" ? value.trim() || undefined : undefined;
}

async function readBlob(repoPath: string, rev: string, path: string): Promise<string | undefined> {
	const res = await gitRaw(repoPath, ["show", `${rev}:${path}`]);
	if (res.code !== 0) return undefined;
	return res.stdout.replaceAll("\r\n", "\n").trim();
}

/**
 * Discovers root review/agent docs and skills from `trustSide` (default `base`).
 * Uses git objects at that revision so untracked or PR-modified files on `head`
 * cannot steer the reviewer unless `trustSide === "head"` is explicitly requested.
 */
export async function discoverRepoContext(view: RepoView, trustSide: Side = "base"): Promise<RepoContext> {
	const rev = view.sha(trustSide);
	const tree = await view.tree(rev);
	const blobs = new Map<string, { mode: string; sha: string }>();
	for (const e of tree) {
		if (e.type === "blob") blobs.set(e.path, { mode: e.mode, sha: e.sha });
	}

	const docs: RepoDoc[] = [];
	const seenHashes = new Set<string>();
	let totalChars = 0;

	for (const candidate of ROOT_DOC_CANDIDATES) {
		const entry = blobs.get(candidate);
		if (!entry) continue;
		// Skip git symlinks pointing to another already-loaded doc (e.g. CLAUDE.md -> AGENTS.md).
		let raw = await readBlob(view.repoPath, rev, candidate);
		if (!raw) continue;
		if (entry.mode === "120000") {
			// Symlink blob content is the target path; skip if target is also a candidate.
			if (ROOT_DOC_CANDIDATES.includes(raw.trim())) continue;
			const resolved = await readBlob(view.repoPath, rev, raw.trim());
			if (!resolved) continue;
			raw = resolved;
		}
		const hash = createHash("sha256").update(raw).digest("hex");
		if (seenHashes.has(hash)) continue;
		seenHashes.add(hash);

		const remaining = MAX_TOTAL_DOC_CHARS - totalChars;
		if (remaining <= 0) break;
		const limit = Math.min(MAX_DOC_CHARS, remaining);
		const truncated = raw.length > limit;
		const content = truncated ? `${raw.slice(0, limit)}\n[… truncated; use read_file with side="${trustSide}" for more]` : raw;
		docs.push({ path: candidate, content, truncated });
		totalChars += content.length;
	}

	const skills: RepoSkill[] = [];
	const seenSkillNames = new Set<string>();
	for (const path of [...blobs.keys()].sort()) {
		let dirName: string | undefined;
		for (const re of SKILL_PATH_PATTERNS) {
			const m = path.match(re);
			if (m) {
				dirName = m[1];
				break;
			}
		}
		if (!dirName) continue;
		const raw = await readBlob(view.repoPath, rev, path);
		if (!raw) continue;
		let frontmatter: Record<string, unknown> = {};
		let body = raw;
		let invalidFrontmatter = false;
		try {
			const parsed = parseFrontmatter<Record<string, unknown>>(raw);
			if (parsed.frontmatter && typeof parsed.frontmatter === "object" && !Array.isArray(parsed.frontmatter)) {
				frontmatter = parsed.frontmatter;
			}
			body = parsed.body;
		} catch {
			// Fall back to directory name and raw content when YAML frontmatter is malformed.
			invalidFrontmatter = true;
		}
		const name = (trimmedString(frontmatter.name) ?? dirName).toLowerCase();
		if (seenSkillNames.has(name)) continue;
		seenSkillNames.add(name);

		const firstLine = invalidFrontmatter
			? undefined
			: body
					.split("\n")
					.map((l) => l.trim())
					.find((l) => l && !l.startsWith("#"));
		const description = (trimmedString(frontmatter.description) ?? firstLine ?? `Skill at ${path}`).replace(/\s+/g, " ");
		const dir = dirname(path);
		const prefix = `${dir}/`;
		const extraFiles = [...blobs.keys()]
			.filter((p) => p.startsWith(prefix) && p !== path)
			.sort();
		skills.push({
			name,
			description,
			path,
			dir,
			body: body.trim(),
			extraFiles,
		});
	}

	return { trustSide, docs, skills };
}

/** Formats discovered root docs and the skill catalog for the reviewer's system prompt. */
export function formatRepoContext(ctx: RepoContext): string {
	const parts: string[] = [];
	if (ctx.docs.length > 0) {
		parts.push(
			`# Repository guidance (from ${ctx.trustSide})`,
			...ctx.docs.map((d) => `## ${d.path}\n\n${d.content}`),
		);
	}
	if (ctx.skills.length > 0) {
		const lines = ctx.skills.map((s) => `- \`${s.name}\` (${s.path}): ${s.description}`);
		parts.push(
			`# Repository skills (from ${ctx.trustSide})`,
			"This repository ships agent skills. If any skill covers code review (e.g. `review-pr`) or a subsystem touched by this change, call `read_skill` to load its instructions before finalizing your review.",
			lines.join("\n"),
		);
	}
	return parts.join("\n\n");
}

/** Parses a GitHub `owner/name` slug from an SSH or HTTPS remote URL, if applicable. */
export function parseGitHubRepo(remoteUrl: string): string | undefined {
	const m = remoteUrl.trim().match(/github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?\/?$/i);
	return m?.[1];
}

/**
 * Infers `{ repo, remoteUrl }` from a local git clone (`upstream` preferred over `origin`),
 * so `openroad-review` works on any repository without a profile.
 */
export async function detectRepoFromGit(repoPath: string): Promise<{ repo: string; remoteUrl?: string }> {
	for (const remote of ["upstream", "origin"]) {
		const res = await gitRaw(repoPath, ["remote", "get-url", remote]);
		if (res.code === 0) {
			const url = res.stdout.trim();
			if (url) {
				return { repo: parseGitHubRepo(url) ?? basename(repoPath), remoteUrl: url };
			}
		}
	}
	return { repo: basename(repoPath) };
}
