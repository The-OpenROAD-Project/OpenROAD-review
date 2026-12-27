/**
 * Branch checkout workspace for a review run.
 *
 * - Local runs: creates a temporary detached git worktree at `head` so the
 *   agent can inspect the full checked-out branch without touching the user's
 *   working tree or branches, then removes the worktree on `dispose()`.
 * - CI runs (`checkoutDir`): operates directly on an existing checkout without
 *   creating or removing a worktree.
 *
 * Direct file writes/edits (enabled only under local `--allow-exec`) are
 * restricted to `workDir`, and `runCommand` spawns with `cwd: workDir` and a
 * secret-stripped environment, but shell commands are not OS-sandboxed: do not
 * use `--allow-exec` on untrusted PRs.
 */
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { git, revParse } from "./git.ts";
import {
	hasGitPathComponent,
	MAX_OUTPUT_CHARS,
	MAX_READ_LINES,
	normalizePath,
	RepoView,
	type Side,
	truncate,
} from "./repo-view.ts";

export const DEFAULT_CMD_TIMEOUT_MS = 60_000;
export const MAX_CMD_TIMEOUT_MS = 300_000;
const KILL_GRACE_MS = 1_000;
const STREAM_DRAIN_MS = 250;

function killProcessTree(proc: Bun.Subprocess<"ignore", "pipe", "pipe">, signal: "SIGTERM" | "SIGKILL"): void {
	if (process.platform === "win32") {
		try {
			Bun.spawnSync(["taskkill", "/T", "/F", "/PID", String(proc.pid)], {
				stdout: "ignore",
				stderr: "ignore",
				stdin: "ignore",
			});
			return;
		} catch {
			// Fall back to signaling the direct child if taskkill is unavailable.
		}
	} else {
		try {
			process.kill(-proc.pid, signal);
			return;
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "ESRCH") return;
		}
	}
	try {
		proc.kill(signal);
	} catch {
		// Process already exited.
	}
}

async function readStream(stream: ReadableStream<Uint8Array>, signal: AbortSignal): Promise<string> {
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	let text = "";
	const onAbort = () => {
		void reader.cancel().catch(() => {});
	};
	signal.addEventListener("abort", onAbort, { once: true });
	try {
		while (!signal.aborted) {
			const { value, done } = await reader.read();
			if (done) break;
			text += decoder.decode(value, { stream: true });
		}
		text += decoder.decode();
	} catch {
		// Stream cancelled after timeout cleanup.
	} finally {
		signal.removeEventListener("abort", onAbort);
		reader.releaseLock();
	}
	return text;
}

const SECRET_ENV_PATTERN =
	/(?:KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL)|^(?:GH_|GITHUB_TOKEN$|GEMINI_|ANTHROPIC_|OPENAI_)/i;

/** Strips credentials, tokens, and provider API keys before spawning a local `--allow-exec` command. */
export function sanitizeCommandEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
	const clean: Record<string, string> = {};
	for (const [k, v] of Object.entries(env)) {
		if (v === undefined) continue;
		if (SECRET_ENV_PATTERN.test(k)) continue;
		clean[k] = v;
	}
	return clean;
}

export interface WorkspaceOptions {
	repoPath: string;
	base: string;
	head: string;
	/** Existing checkout directory (e.g. from CI). When set, no temp worktree is created. */
	checkoutDir?: string;
	/** When set, existing checkout's HEAD must match this exact commit SHA. */
	expectHead?: string;
}

export class Workspace {
	readonly view: RepoView;
	private readonly realWorkDir: string;

	private constructor(
		readonly repoPath: string,
		readonly workDir: string,
		readonly base: string,
		readonly head: string,
		private readonly ownsWorktree: boolean,
		private readonly tempRoot?: string,
	) {
		this.view = new RepoView(repoPath, base, head);
		this.realWorkDir = realpathSync(workDir);
	}

	static async create(opts: WorkspaceOptions): Promise<Workspace> {
		if (opts.checkoutDir) {
			const abs = resolve(opts.checkoutDir);
			if (!existsSync(abs)) throw new Error(`checkout directory does not exist: ${abs}`);
			if (opts.expectHead) {
				const expected = opts.expectHead.trim().toLowerCase();
				const actual = (await revParse(abs, "HEAD")).toLowerCase();
				if (actual !== expected) {
					throw new Error(`checkout HEAD (${actual}) does not match expected head (${expected}) in ${abs}`);
				}
			}
			return new Workspace(opts.repoPath, abs, opts.base, opts.head, false);
		}
		const tempRoot = mkdtempSync(join(tmpdir(), "openroad-review-wt-"));
		const workDir = join(tempRoot, "head");
		try {
			await git(opts.repoPath, ["worktree", "add", "--quiet", "--detach", workDir, opts.head]);
		} catch (err) {
			rmSync(tempRoot, { recursive: true, force: true });
			throw err;
		}
		return new Workspace(opts.repoPath, workDir, opts.base, opts.head, true, tempRoot);
	}

	async dispose(): Promise<void> {
		if (!this.ownsWorktree) return;
		await git(this.repoPath, ["worktree", "remove", "--force", this.workDir]).catch(() => {});
		if (this.tempRoot) rmSync(this.tempRoot, { recursive: true, force: true });
	}

	/**
	 * Resolves a repo-relative path inside `workDir`, rejecting traversal and
	 * any symlink (including dangling symlinks) on every path component.
	 */
	safePath(rawPath: string): { rel: string; abs: string } {
		const rel = normalizePath(rawPath);
		const checkRoot = (target: string) => {
			const diff = relative(this.realWorkDir, target);
			if (diff.startsWith("..") || diff === ".." || isAbsolute(diff) || (sep !== "/" && diff.includes("..\\"))) {
				throw new Error(`path escapes workspace: ${rawPath}`);
			}
		};
		const absReal = resolve(this.realWorkDir, rel);
		checkRoot(absReal);
		if (rel !== "") {
			let current = this.realWorkDir;
			for (const part of rel.split("/")) {
				current = join(current, part);
				let lst;
				try {
					lst = lstatSync(current);
				} catch (err) {
					const code = (err as NodeJS.ErrnoException).code;
					if (code === "ENOENT" || code === "ENOTDIR") break;
					throw err;
				}
				if (lst.isSymbolicLink()) {
					throw new Error(`refusing symlink in workspace path: ${rawPath}`);
				}
			}
		}
		let probe = absReal;
		while (true) {
			try {
				lstatSync(probe);
				checkRoot(realpathSync(probe));
				break;
			} catch (err) {
				const code = (err as NodeJS.ErrnoException).code;
				if (code !== "ENOENT" && code !== "ENOTDIR") throw err;
				const parent = dirname(probe);
				if (parent === probe) break;
				probe = parent;
			}
		}
		return { rel, abs: resolve(this.workDir, rel) };
	}

	/** Reads a file at `head` (from the checked-out workspace) or `base` (from git objects). */
	async readFile(rawPath: string, side: Side, start = 1, end?: number): Promise<string> {
		const normalized = normalizePath(rawPath);
		if (hasGitPathComponent(normalized)) throw new Error(`refusing to read ${normalized}: .git paths are not allowed`);
		if (side === "base") return this.view.readFile(rawPath, "base", start, end);
		const { rel, abs } = this.safePath(rawPath);
		if (!existsSync(abs)) {
			// Fall back to RepoView for submodules not checked out in the detached worktree.
			return this.view.readFile(rawPath, "head", start, end);
		}
		const st = statSync(abs);
		if (st.isDirectory()) return `${rel} is a directory; use list_dir.`;
		const text = readFileSync(abs, "utf8");
		const lines = text.split("\n");
		if (lines.at(-1) === "") lines.pop();
		const first = Math.max(1, start);
		const last = Math.min(lines.length, end ?? first + 299, first + MAX_READ_LINES - 1);
		if (first > lines.length) return `${rel} has only ${lines.length} lines.`;
		const width = String(last).length;
		const body = lines
			.slice(first - 1, last)
			.map((l, i) => `${String(first + i).padStart(width)}  ${l}`)
			.join("\n");
		const more = last < lines.length ? `\n[lines ${first}-${last} of ${lines.length}; read on with start_line=${last + 1}]` : "";
		return truncate(`${rel} @ head (${this.head.slice(0, 12)}), lines ${first}-${last} of ${lines.length}:\n${body}${more}`);
	}

	/** Lists a directory at `head` (from the checked-out workspace) or `base` (from git objects). */
	async listDir(rawPath: string, side: Side): Promise<string> {
		const normalized = normalizePath(rawPath);
		if (hasGitPathComponent(normalized)) throw new Error(`refusing to list ${normalized}: .git paths are not allowed`);
		if (side === "base") return this.view.listDir(rawPath, "base");
		const { rel, abs } = this.safePath(rawPath);
		if (!existsSync(abs) || !statSync(abs).isDirectory()) return this.view.listDir(rawPath, "head");
		const entries = readdirSync(abs, { withFileTypes: true })
			.filter((e) => e.name !== ".git")
			.sort((a, b) => a.name.localeCompare(b.name))
			.map((e) => (e.isDirectory() ? `${e.name}/` : e.name));
		return truncate(entries.join("\n") || `${rel || "."} is empty.`);
	}

	/** Writes a file inside `workDir` (local `--allow-exec` only). */
	writeFile(rawPath: string, content: string): string {
		const normalized = normalizePath(rawPath);
		if (normalized === "" || hasGitPathComponent(normalized)) throw new Error(`refusing to write ${normalized}`);
		const { rel, abs } = this.safePath(rawPath);
		mkdirSync(dirname(abs), { recursive: true });
		writeFileSync(abs, content, "utf8");
		return `Wrote ${rel} (${content.length} chars).`;
	}

	/** Replaces an exact substring in a file inside `workDir` (local `--allow-exec` only). */
	editFile(rawPath: string, oldString: string, newString: string): string {
		const normalized = normalizePath(rawPath);
		if (normalized === "" || hasGitPathComponent(normalized)) throw new Error(`refusing to edit ${normalized}`);
		const { rel, abs } = this.safePath(rawPath);
		if (!existsSync(abs)) return `No file ${rel} in workspace.`;
		const current = readFileSync(abs, "utf8");
		const first = current.indexOf(oldString);
		if (first < 0) return `old_string not found in ${rel}.`;
		if (current.indexOf(oldString, first + 1) >= 0) return `old_string matches multiple locations in ${rel}; include more context.`;
		const next = current.slice(0, first) + newString + current.slice(first + oldString.length);
		writeFileSync(abs, next, "utf8");
		return `Edited ${rel}.`;
	}

	/** Runs a command inside `workDir` with a secret-stripped env and hard timeout (local `--allow-exec` only). */
	async runCommand(command: string, timeoutMs = DEFAULT_CMD_TIMEOUT_MS): Promise<string> {
		const ms = Math.max(1_000, Math.min(timeoutMs, MAX_CMD_TIMEOUT_MS));
		const shell = process.platform === "win32" ? ["cmd", "/c", command] : ["sh", "-c", command];
		const proc = Bun.spawn(shell, {
			cwd: this.workDir,
			env: sanitizeCommandEnv(),
			stdout: "pipe",
			stderr: "pipe",
			stdin: "ignore",
			detached: process.platform !== "win32",
		});
		let timedOut = false;
		let killTimer: ReturnType<typeof setTimeout> | undefined;
		let drainTimer: ReturnType<typeof setTimeout> | undefined;
		const streamAbort = new AbortController();
		const timer = setTimeout(() => {
			timedOut = true;
			killProcessTree(proc, "SIGTERM");
			killTimer = setTimeout(() => {
				killProcessTree(proc, "SIGKILL");
				// Unblock pipe reads if a descendant escaped the process group (e.g. setsid).
				drainTimer = setTimeout(() => streamAbort.abort(), STREAM_DRAIN_MS);
			}, KILL_GRACE_MS);
		}, ms);
		try {
			const [stdout, stderr, code] = await Promise.all([
				readStream(proc.stdout, streamAbort.signal),
				readStream(proc.stderr, streamAbort.signal),
				proc.exited,
			]);
			const parts = [
				timedOut ? `[command timed out after ${Math.round(ms / 1000)}s]` : `exit code: ${code}`,
				stdout.trim() ? `stdout:\n${stdout.trimEnd()}` : "",
				stderr.trim() ? `stderr:\n${stderr.trimEnd()}` : "",
			].filter(Boolean);
			return truncate(parts.join("\n\n"), MAX_OUTPUT_CHARS);
		} finally {
			clearTimeout(timer);
			if (killTimer) clearTimeout(killTimer);
			if (drainTimer) clearTimeout(drainTimer);
		}
	}
}
