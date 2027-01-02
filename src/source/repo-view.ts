/**
 * Read-only view of two revisions of a repository, read straight from git
 * objects: nothing is checked out, the user's working tree is never touched,
 * and no path can reach outside the repository. Submodules (OpenROAD's
 * `openroad/sta`) are read from the submodule's own clone when it has the
 * pinned commit.
 */
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import {
	deepenShallowHistory,
	type GitResult,
	git,
	gitRaw,
	hasCommit,
	isAncestor,
	readShallowCommits,
	revParse,
	type ShallowDeepenTarget,
} from "./git.ts";

export type Side = "head" | "base";

/** Upper bound on the text a single tool call returns. */
export const MAX_OUTPUT_CHARS = 30_000;
export const MAX_READ_OUTPUT_CHARS = 48_000;
export const MAX_READ_LINES = 800;

interface TreeEntry {
	mode: string;
	type: "blob" | "tree" | "commit";
	sha: string;
	path: string;
}

interface Submodule {
	path: string;
	sha: string;
	repo: string | undefined;
}

export function truncate(text: string, limit = MAX_OUTPUT_CHARS): string {
	if (text.length <= limit) return text;
	const cut = text.slice(0, limit);
	const lines = cut.split("\n").length;
	return `${cut}\n[… output truncated after ${lines} lines (${text.length} chars total); narrow the query]`;
}

export function hasGitPathComponent(path: string): boolean {
	return path.split("/").some((part) => part.toLowerCase() === ".git");
}

export function normalizePath(path: string): string {
	let p = path.trim().replaceAll("\\", "/");
	while (p.startsWith("/")) p = p.slice(1);
	if (p.endsWith("/")) p = p.slice(0, -1);
	const parts = p.split("/").filter((part) => part !== "" && part !== ".");
	if (parts.includes("..")) throw new Error(`path may not contain '..': ${path}`);
	return parts.join("/");
}

export interface FileSlice {
	text: string;
	/** Exact line range delivered (absent for errors or mid-line truncations). */
	range?: { start: number; end: number; total: number };
	truncated: boolean;
}

/**
 * Formats a numbered file line slice within `maxChars`, cutting cleanly at a
 * line boundary whenever possible so the header, continuation hint, and
 * returned `range` match the exact lines delivered.
 */
export function formatFileSlice(opts: {
	path: string;
	side: Side;
	rev: string;
	content: string;
	start: number;
	end?: number;
	maxChars?: number;
}): FileSlice {
	const lines = opts.content.split("\n");
	if (lines.at(-1) === "") lines.pop();
	const first = Math.max(1, opts.start);
	if (first > lines.length) {
		return { text: `${opts.path} has only ${lines.length} lines.`, truncated: false };
	}
	const last = Math.min(lines.length, opts.end ?? Number.POSITIVE_INFINITY, first + MAX_READ_LINES - 1);
	if (last < first) {
		return { text: `${opts.path}: empty line range (${first}-${last}).`, truncated: false };
	}
	const width = String(last).length;
	const numbered = lines.slice(first - 1, last).map((l, i) => `${String(first + i).padStart(width)}  ${l}`);
	const shortRev = opts.rev.slice(0, 12);
	const makeText = (endLine: number, bodyLines: string[]) => {
		const more =
			endLine < lines.length
				? `\n[lines ${first}-${endLine} of ${lines.length}; read on with start_line=${endLine + 1}]`
				: "";
		return `${opts.path} @ ${opts.side} (${shortRev}), lines ${first}-${endLine} of ${lines.length}:\n${bodyLines.join("\n")}${more}`;
	};
	const full = makeText(last, numbered);
	const limit = opts.maxChars ?? MAX_READ_OUTPUT_CHARS;
	if (full.length <= limit) {
		return { text: full, range: { start: first, end: last, total: lines.length }, truncated: false };
	}
	// Include the continuation footer in overhead even when the requested slice reached EOF.
	const worstFooterLen = `\n[lines ${first}-${last} of ${lines.length}; read on with start_line=${last + 1}]`.length;
	const maxOverhead = `${opts.path} @ ${opts.side} (${shortRev}), lines ${first}-${last} of ${lines.length}:\n`.length + worstFooterLen;
	let used = maxOverhead;
	let count = 0;
	for (const line of numbered) {
		const add = (count > 0 ? 1 : 0) + line.length;
		if (used + add > limit) break;
		used += add;
		count++;
	}
	while (count > 0) {
		const actualEnd = first + count - 1;
		const fitted = makeText(actualEnd, numbered.slice(0, count));
		if (fitted.length <= limit) {
			return { text: fitted, range: { start: first, end: actualEnd, total: lines.length }, truncated: false };
		}
		count--;
	}
	return { text: truncate(full, limit), truncated: true };
}

/** Refits an already-formatted `FileSlice` to a tighter batch character budget at a line boundary. */
export function fitFileSlice(slice: FileSlice, maxChars: number): FileSlice {
	if (slice.text.length <= maxChars) return slice;
	if (!slice.range) return { text: truncate(slice.text, maxChars), truncated: true };

	const nl = slice.text.indexOf("\n");
	if (nl < 0) return { text: truncate(slice.text, maxChars), truncated: true };
	const header = slice.text.slice(0, nl);
	const rest = slice.text.slice(nl + 1);
	const allLines = rest.split("\n");
	const hasFooter = allLines.at(-1)?.startsWith("[lines ") && allLines.at(-1)?.includes("read on with start_line=");
	const bodyLines = hasFooter ? allLines.slice(0, -1) : allLines;

	const { start, total } = slice.range;
	const headerPrefix = header.replace(/lines \d+-\d+ of \d+:$/, "");
	const build = (endLine: number, kept: string[]) => {
		const footer =
			endLine < total ? `\n[lines ${start}-${endLine} of ${total}; read on with start_line=${endLine + 1}]` : "";
		return `${headerPrefix}lines ${start}-${endLine} of ${total}:\n${kept.join("\n")}${footer}`;
	};
	// Include the continuation footer in overhead even when the original slice reached EOF.
	const worstFooterLen = `\n[lines ${start}-${total} of ${total}; read on with start_line=${total + 1}]`.length;
	const overhead = `${headerPrefix}lines ${start}-${total} of ${total}:\n`.length + worstFooterLen;
	let used = overhead;
	let count = 0;
	for (const line of bodyLines) {
		const add = (count > 0 ? 1 : 0) + line.length;
		if (used + add > maxChars) break;
		used += add;
		count++;
	}
	while (count > 0) {
		const actualEnd = start + count - 1;
		const fitted = build(actualEnd, bodyLines.slice(0, count));
		if (fitted.length <= maxChars) {
			return { text: fitted, range: { start, end: actualEnd, total }, truncated: false };
		}
		count--;
	}
	return { text: truncate(slice.text, maxChars), truncated: true };
}

const MAX_HISTORY_DEEPENS = 3;

function hasShallowBoundaryInBlame(blameOut: string, shallow: Set<string>): boolean {
	if (shallow.size === 0) return false;
	for (const match of blameOut.matchAll(/(?:^|\n)\^([0-9a-f]{4,40})/gi)) {
		const prefix = match[1]!.toLowerCase();
		for (const sha of shallow) {
			if (sha.startsWith(prefix)) return true;
		}
	}
	return false;
}

export class RepoView {
	private trees = new Map<string, Promise<TreeEntry[]>>();
	private submodules = new Map<string, Promise<Submodule[]>>();
	private historyDeepens = 0;
	private deepenGeneration = 0;
	private activeDeepen?: Promise<GitResult>;

	constructor(
		readonly repoPath: string,
		readonly base: string,
		readonly head: string,
		private readonly deepen?: ShallowDeepenTarget,
	) {}

	/** Serializes concurrent shallow-history deepens so parallel tool calls never contend on .git/shallow.lock. */
	private async deepenHistoryOnce(): Promise<"deepened" | "limit" | "failed"> {
		if (this.activeDeepen) {
			const res = await this.activeDeepen;
			return res.code === 0 ? "deepened" : "failed";
		}
		if (!this.deepen || this.historyDeepens >= MAX_HISTORY_DEEPENS) return "limit";
		this.historyDeepens++;
		const p = deepenShallowHistory(this.repoPath, this.deepen, 200, { timeoutMs: 120_000 });
		this.activeDeepen = p;
		try {
			const res = await p;
			if (res.code === 0) {
				this.deepenGeneration++;
				return "deepened";
			}
			return "failed";
		} finally {
			if (this.activeDeepen === p) this.activeDeepen = undefined;
		}
	}

	sha(side: Side): string {
		return side === "base" ? this.base : this.head;
	}

	/** Every entry of a revision's tree, recursively. Cached per revision. */
	tree(rev: string): Promise<TreeEntry[]> {
		let cached = this.trees.get(rev);
		if (!cached) {
			cached = git(this.repoPath, ["ls-tree", "-r", "-z", rev]).then((out) =>
				out
					.split("\0")
					.filter(Boolean)
					.map((line) => {
						const tab = line.indexOf("\t");
						const [mode, type, sha] = line.slice(0, tab).split(" ");
						return { mode: mode!, type: type as TreeEntry["type"], sha: sha!, path: line.slice(tab + 1) };
					}),
			);
			this.trees.set(rev, cached);
		}
		return cached;
	}

	private submodulesAt(rev: string): Promise<Submodule[]> {
		let cached = this.submodules.get(rev);
		if (!cached) {
			cached = this.tree(rev).then((entries) =>
				Promise.all(
					entries
						.filter((e) => e.type === "commit")
						.map(async (e) => {
							const dir = join(this.repoPath, e.path);
							let repo: string | undefined;
							if (existsSync(join(dir, ".git"))) {
								const top = await gitRaw(dir, ["rev-parse", "--show-toplevel"]);
								if (top.code === 0 && resolve(top.stdout.trim()) === resolve(dir) && (await hasCommit(dir, e.sha)))
									repo = dir;
							}
							return { path: e.path, sha: e.sha, repo };
						}),
				),
			);
			this.submodules.set(rev, cached);
		}
		return cached;
	}

	/** The submodule containing `path`, if any. */
	private async submoduleFor(rev: string, path: string): Promise<Submodule | undefined> {
		const subs = await this.submodulesAt(rev);
		return subs.find((s) => path === s.path || path.startsWith(`${s.path}/`));
	}

	private static unavailable(sub: Submodule): string {
		return `${sub.path} is a git submodule (pinned at ${sub.sha.slice(0, 12)}) that is not available in the local clone, so its files cannot be read. Reason from how the parent repo uses its API instead, and say so if it limits a conclusion.`;
	}

	/** File content at a side, as numbered lines with structured line-range metadata. */
	async readFileSlice(rawPath: string, side: Side, start = 1, end?: number): Promise<FileSlice> {
		const path = normalizePath(rawPath);
		if (hasGitPathComponent(path)) throw new Error(`refusing to read ${path}: .git paths are not allowed`);
		const rev = this.sha(side);
		const sub = await this.submoduleFor(rev, path);
		let text: string;
		if (sub && path !== sub.path) {
			if (!sub.repo) return { text: RepoView.unavailable(sub), truncated: false };
			const res = await gitRaw(sub.repo, ["show", `${sub.sha}:${path.slice(sub.path.length + 1)}`]);
			if (res.code !== 0) return { text: `No file ${path} at ${side} (${rev.slice(0, 12)}).`, truncated: false };
			text = res.stdout;
		} else {
			const res = await gitRaw(this.repoPath, ["show", `${rev}:${path}`]);
			if (res.code !== 0) {
				return {
					text: `No file ${path} at ${side} (${rev.slice(0, 12)}). Use find_files to locate it.`,
					truncated: false,
				};
			}
			text = res.stdout;
			if (text.startsWith(`tree ${rev}:`)) return { text: `${path} is a directory; use list_dir.`, truncated: false };
		}
		return formatFileSlice({ path, side, rev, content: text, start, end });
	}

	/** File content at a side, as numbered lines. */
	async readFile(rawPath: string, side: Side, start = 1, end?: number): Promise<string> {
		return (await this.readFileSlice(rawPath, side, start, end)).text;
	}

	async grep(
		pattern: string,
		side: Side,
		opts: { pathGlob?: string; ignoreCase?: boolean; fixed?: boolean; context?: number; maxResults?: number } = {},
	): Promise<string> {
		const rev = this.sha(side);
		const max = Math.min(opts.maxResults ?? 150, 500);
		const args = ["grep", "-n", "-I", "--full-name", opts.fixed ? "-F" : "-E"];
		if (opts.ignoreCase) args.push("-i");
		if (opts.context) args.push(`-C${Math.min(opts.context, 5)}`);
		args.push("-e", pattern, rev, "--");
		const glob = opts.pathGlob ? normalizePath(opts.pathGlob) : undefined;
		if (glob) args.push(`:(glob)${glob}`);
		const res = await gitRaw(this.repoPath, args);
		if (res.code > 1) return `grep failed: ${res.stderr.trim()}`;
		const prefix = `${rev}:`;
		let lines = res.stdout
			.split("\n")
			.filter(Boolean)
			.map((l) => (l.startsWith(prefix) ? l.slice(prefix.length) : l));
		let note = "";
		const sub = glob ? await this.submoduleFor(rev, glob.split("*")[0]!.replace(/\/$/, "")) : undefined;
		if (sub) {
			if (!sub.repo) note = `\n[${RepoView.unavailable(sub)}]`;
			else {
				const inner = glob!.length > sub.path.length ? glob!.slice(sub.path.length + 1) : "**";
				const subArgs = args.slice(0, args.indexOf(rev)).concat([sub.sha, "--", `:(glob)${inner || "**"}`]);
				const subRes = await gitRaw(sub.repo, subArgs);
				lines = lines.concat(
					subRes.stdout
						.split("\n")
						.filter(Boolean)
						.map((l) => `${sub.path}/${l.startsWith(`${sub.sha}:`) ? l.slice(sub.sha.length + 1) : l}`),
				);
			}
		}
		if (lines.length === 0) return `No matches for /${pattern}/ at ${side}${glob ? ` in ${glob}` : ""}.${note}`;
		const shown = lines.slice(0, max);
		const more = lines.length > max ? `\n[${lines.length - max} more matches; narrow path_glob or the pattern]` : "";
		return truncate(`${shown.join("\n")}${more}${note}`);
	}

	async findFiles(rawGlob: string, side: Side, limit = 300): Promise<string> {
		const glob = new Bun.Glob(normalizePath(rawGlob));
		const entries = await this.tree(this.sha(side));
		const hits = entries.filter((e) => e.type !== "tree" && glob.match(e.path)).map((e) => e.path);
		if (hits.length === 0) return `No files match ${rawGlob} at ${side}.`;
		const more = hits.length > limit ? `\n[${hits.length - limit} more; narrow the glob]` : "";
		return `${hits.slice(0, limit).join("\n")}${more}`;
	}

	async listDir(rawPath: string, side: Side): Promise<string> {
		const path = normalizePath(rawPath);
		const rev = this.sha(side);
		const sub = await this.submoduleFor(rev, path);
		if (sub && !sub.repo) return RepoView.unavailable(sub);
		const [repo, treeish] =
			sub?.repo
				? [sub.repo, path === sub.path ? sub.sha : `${sub.sha}:${path.slice(sub.path.length + 1)}`]
				: [this.repoPath, path ? `${rev}:${path}` : rev];
		const res = await gitRaw(repo, ["ls-tree", treeish]);
		if (res.code !== 0) return `No directory ${path || "."} at ${side}.`;
		const lines = res.stdout
			.split("\n")
			.filter(Boolean)
			.map((l) => {
				const [meta, name] = l.split("\t");
				const type = meta!.split(" ")[1];
				return type === "tree" ? `${name}/` : type === "commit" ? `${name}/ (submodule)` : name!;
			});
		return truncate(lines.join("\n"));
	}

	/** Diff from base to head, optionally for one path. */
	async diff(rawPath?: string, exclude: string[] = []): Promise<string> {
		const args = ["diff", "--no-color", "--no-ext-diff", "--no-textconv", "-U5", this.base, this.head, "--"];
		if (rawPath) args.push(normalizePath(rawPath));
		else for (const ex of exclude) args.push(`:(exclude,glob)${ex}`);
		return git(this.repoPath, args);
	}

	/**
	 * Commit history. Subjects of the change's own commits (after base) are
	 * hidden: they are untrusted author text, like the PR body.
	 */
	async log(opts: { path?: string; maxCount?: number; side: Side }): Promise<string> {
		const maxCount = Math.min(opts.maxCount ?? 20, 50);
		const rev = this.sha(opts.side);
		const args = ["log", "--date=short", "--format=%H%x00%h %ad %an%x00%s", `-n${maxCount}`, rev];
		if (opts.path) args.push("--", normalizePath(opts.path));
		const runLog = () => gitRaw(this.repoPath, args);
		const hitsBoundary = (stdout: string, s: Set<string>) => {
			if (s.size === 0) return false;
			const rows = stdout.split("\n").filter(Boolean);
			// A path-filtered log returning fewer than maxCount commits (including 0 for a
			// file deleted before the shallow boundary) may be missing older history past .git/shallow.
			if (opts.path && rows.length < maxCount) return true;
			return rows.some((line) => s.has((line.split("\0")[0] ?? "").toLowerCase()));
		};

		let res: GitResult;
		let incompleteNote = "";
		while (true) {
			if (this.activeDeepen) {
				await this.activeDeepen;
				continue;
			}
			// Snapshot generation and shallow boundaries BEFORE invoking git so a concurrent
			// deepen finishing mid-command cannot hide a stale boundary result.
			const genBefore = this.deepenGeneration;
			const shallow = await readShallowCommits(this.repoPath);
			res = await runLog();
			if (this.activeDeepen || this.deepenGeneration !== genBefore) continue;
			if (res.code !== 0 || !hitsBoundary(res.stdout, shallow)) break;
			const outcome = await this.deepenHistoryOnce();
			if (outcome !== "deepened") {
				incompleteNote =
					outcome === "failed"
						? "\n[note: shallow history deepen failed; older commits past the boundary may be omitted]"
						: "\n[note: shallow history boundary reached; older commits may be omitted]";
				break;
			}
		}
		if (res.code !== 0) return `git log failed: ${res.stderr.trim()}`;
		const own = new Set(
			opts.side === "head" ? (await git(this.repoPath, ["rev-list", `${this.base}..${this.head}`])).split("\n").filter(Boolean) : [],
		);
		const out = res.stdout
			.split("\n")
			.filter(Boolean)
			.map((line) => {
				const [sha, meta, subject] = line.split("\0");
				return `${meta}\n    ${own.has(sha!) ? "[message hidden: commits in this change are reviewed by their code]" : subject}`;
			})
			.join("\n");
		return `${truncate(out || "No commits.")}${incompleteNote}`;
	}

	async blame(rawPath: string, start: number, end: number, side: Side): Promise<string> {
		const path = normalizePath(rawPath);
		const last = Math.min(end, start + 199);
		const runBlame = () =>
			gitRaw(this.repoPath, ["blame", "-w", "--date=short", "-L", `${start},${last}`, this.sha(side), "--", path]);
		let res: GitResult;
		let incompleteNote = "";
		while (true) {
			if (this.activeDeepen) {
				await this.activeDeepen;
				continue;
			}
			// Snapshot generation and shallow boundaries BEFORE running git blame so a concurrent
			// deepen cannot erase a boundary before inspection.
			const genBefore = this.deepenGeneration;
			const shallow = await readShallowCommits(this.repoPath);
			res = await runBlame();
			if (this.activeDeepen || this.deepenGeneration !== genBefore) continue;
			if (res.code !== 0 || !hasShallowBoundaryInBlame(res.stdout, shallow)) break;
			const outcome = await this.deepenHistoryOnce();
			if (outcome !== "deepened") {
				incompleteNote =
					outcome === "failed"
						? "\n[note: shallow history deepen failed; attribution for lines marked with '^' may be incomplete]"
						: "\n[note: shallow history boundary reached; attribution for lines marked with '^' may be incomplete]";
				break;
			}
		}
		return res.code === 0 ? `${truncate(res.stdout)}${incompleteNote}` : `git blame failed: ${res.stderr.trim()}`;
	}

	/**
	 * A commit (metadata, stat and patch) or `rev:path` file content. Commits
	 * after the base are the PR's own; their messages are hidden unless
	 * `showPrMessages`, because they are untrusted author text. The reviewer's
	 * git_show tool always hides them.
	 */
	async show(rawSpec: string, showPrMessages: boolean): Promise<string> {
		// The spec comes from the model. A leading '-' would be parsed as an
		// option (e.g. --output=<file> writes anywhere), so refuse it outright and
		// also end option parsing before the spec.
		const spec = rawSpec.trim();
		if (spec === "" || spec.startsWith("-")) return `Invalid spec ${JSON.stringify(rawSpec)}: expected a commit sha or rev:path.`;
		const colon = spec.indexOf(":");
		if (colon > 0) {
			const res = await gitRaw(this.repoPath, ["show", "--no-textconv", "--end-of-options", spec]);
			return res.code === 0 ? truncate(res.stdout) : `git show ${spec} failed: ${res.stderr.trim()}`;
		}
		if (this.activeDeepen) await this.activeDeepen;
		if (!(await hasCommit(this.repoPath, spec))) {
			const shallow = await readShallowCommits(this.repoPath);
			return shallow.size > 0
				? `Unknown commit ${spec} (note: clone is shallow; older commits may lie past the shallow boundary).`
				: `Unknown commit ${spec}.`;
		}
		const fullSha = (await revParse(this.repoPath, spec)).toLowerCase();
		let shallow = await readShallowCommits(this.repoPath);
		let incompleteNote = "";
		while (shallow.has(fullSha)) {
			const outcome = await this.deepenHistoryOnce();
			if (outcome !== "deepened") {
				incompleteNote =
					outcome === "failed"
						? "\n[note: shallow history deepen failed; commit is at the shallow boundary so its patch may be incomplete]"
						: "\n[note: commit is at the shallow history boundary; its parent is absent so its patch may show whole files]";
				break;
			}
			shallow = await readShallowCommits(this.repoPath);
		}
		const inBase = await isAncestor(this.repoPath, spec, this.base);
		const format = inBase || showPrMessages ? "commit %H%nAuthor: %an%nDate:   %ad%n%n%B" : "commit %H%nAuthor: %an%nDate:   %ad%n%n[message hidden: commits in this change are reviewed by their code]";
		const res = await gitRaw(this.repoPath, ["show", "--no-color", "--no-ext-diff", "--no-textconv", "--date=short", "--stat", "-p", `--format=${format}`, "--end-of-options", spec]);
		return res.code === 0 ? `${truncate(res.stdout)}${incompleteNote}` : `git show failed: ${res.stderr.trim()}`;
	}
}
