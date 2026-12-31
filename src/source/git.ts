/** Runs git with an argument array: no shell, so it behaves the same on Windows and Linux. */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

export interface GitResult {
	stdout: string;
	stderr: string;
	code: number;
	/** True when stdout was stopped at `maxOutputBytes`. */
	truncated?: boolean;
}

export interface ShallowDeepenTarget {
	remoteUrl: string;
	refspecs: string[];
}

export class GitError extends Error {
	constructor(
		readonly args: string[],
		readonly result: GitResult,
	) {
		super(`git ${args.join(" ")} failed (${result.code}): ${result.stderr.trim() || result.stdout.trim()}`);
	}
}

export interface GitRawOptions {
	extraEnv?: Record<string, string>;
	timeoutMs?: number;
	maxOutputBytes?: number;
}

async function readLimited(stream: ReadableStream<Uint8Array>, maxBytes?: number, onLimit?: () => void): Promise<string> {
	if (maxBytes === undefined) return new Response(stream).text();
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	let out = "";
	let total = 0;
	try {
		while (true) {
			const { value, done } = await reader.read();
			if (done) break;
			if (!value) continue;
			if (total + value.byteLength > maxBytes) {
				const keep = Math.max(0, maxBytes - total);
				if (keep > 0) out += decoder.decode(value.subarray(0, keep), { stream: false });
				onLimit?.();
				await reader.cancel().catch(() => {});
				break;
			}
			total += value.byteLength;
			out += decoder.decode(value, { stream: true });
		}
		out += decoder.decode();
	} catch {
		// Stream cancelled after hitting maxBytes or timeout.
	}
	return out;
}

export async function gitRaw(cwd: string, args: string[], opts?: GitRawOptions): Promise<GitResult> {
	const timeoutMs = opts?.timeoutMs;
	if (timeoutMs !== undefined && timeoutMs <= 0) return { stdout: "", stderr: "timed out", code: 124 };
	const proc = Bun.spawn(["git", "-c", "core.quotepath=off", "-c", "color.ui=false", ...args], {
		cwd,
		stdout: "pipe",
		stderr: "pipe",
		stdin: "ignore",
		env: { ...process.env, ...opts?.extraEnv, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
	});
	let timedOut = false;
	let capped = false;
	const timer =
		timeoutMs !== undefined
			? setTimeout(() => {
					timedOut = true;
					proc.kill();
				}, timeoutMs)
			: undefined;
	try {
		const [stdout, stderr, code] = await Promise.all([
			readLimited(proc.stdout, opts?.maxOutputBytes, () => {
				capped = true;
				proc.kill();
			}),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		if (timedOut) return { stdout: "", stderr: "timed out", code: 124 };
		return { stdout, stderr, code: capped ? 0 : code, ...(capped ? { truncated: true } : {}) };
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}

/**
 * Returns ephemeral GIT_CONFIG_* env vars supplying basic auth for an HTTPS
 * GitHub remote when GH_TOKEN is set, without persisting credentials on disk
 * or exposing the token in process argv.
 */
export function gitFetchAuthEnv(url: string, env: NodeJS.ProcessEnv = process.env): Record<string, string> | undefined {
	const token = env.GH_TOKEN?.trim();
	if (!token) return undefined;
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return undefined;
	}
	if (parsed.protocol !== "https:") return undefined;
	let serverOrigin = "https://github.com";
	if (env.GITHUB_SERVER_URL) {
		try {
			serverOrigin = new URL(env.GITHUB_SERVER_URL).origin;
		} catch {
			// Ignore malformed GITHUB_SERVER_URL and keep default github.com origin.
		}
	}
	if (parsed.origin !== serverOrigin) return undefined;
	const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
	const existingCount = Number.parseInt(env.GIT_CONFIG_COUNT ?? "0", 10);
	const base = Number.isFinite(existingCount) && existingCount > 0 ? existingCount : 0;
	const headerKey = `http.${parsed.origin}/.extraheader`;
	// Reset inherited multi-valued extraheader (e.g. from actions/checkout persist-credentials)
	// before setting our ephemeral header so Git never sends duplicate Authorization headers.
	return {
		GIT_CONFIG_COUNT: String(base + 2),
		[`GIT_CONFIG_KEY_${base}`]: headerKey,
		[`GIT_CONFIG_VALUE_${base}`]: "",
		[`GIT_CONFIG_KEY_${base + 1}`]: headerKey,
		[`GIT_CONFIG_VALUE_${base + 1}`]: `AUTHORIZATION: basic ${basic}`,
	};
}

/** Runs git and throws on a non-zero exit. */
export async function git(cwd: string, args: string[], extraEnv?: Record<string, string>): Promise<string> {
	const result = await gitRaw(cwd, args, extraEnv ? { extraEnv } : undefined);
	if (result.code !== 0) throw new GitError(args, result);
	return result.stdout;
}

export async function isShallowRepo(cwd: string): Promise<boolean> {
	const res = await gitRaw(cwd, ["rev-parse", "--is-shallow-repository"]);
	return res.code === 0 && res.stdout.trim() === "true";
}

export async function readShallowCommits(cwd: string): Promise<Set<string>> {
	if (!(await isShallowRepo(cwd))) return new Set();
	const res = await gitRaw(cwd, ["rev-parse", "--git-path", "shallow"]);
	if (res.code !== 0 || !res.stdout.trim()) return new Set();
	const shallowPath = resolve(cwd, res.stdout.trim());
	if (!existsSync(shallowPath)) return new Set();
	let content: string;
	try {
		content = readFileSync(shallowPath, "utf8");
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return new Set();
		throw err;
	}
	const commits = content
		.split("\n")
		.map((l) => l.trim().toLowerCase())
		.filter((l) => /^[0-9a-f]{40}$/.test(l));
	return new Set(commits);
}

export async function deepenShallowHistory(
	cwd: string,
	target: ShallowDeepenTarget,
	depth: number | "unshallow",
	opts: { timeoutMs?: number } = {},
): Promise<GitResult> {
	const depthArg = depth === "unshallow" ? "--unshallow" : `--deepen=${depth}`;
	const extraEnv = gitFetchAuthEnv(target.remoteUrl);
	const rawOpts: GitRawOptions = {
		...(extraEnv ? { extraEnv } : {}),
		...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
	};
	return gitRaw(
		cwd,
		["fetch", "--no-tags", "--quiet", depthArg, target.remoteUrl, ...target.refspecs],
		Object.keys(rawOpts).length > 0 ? rawOpts : undefined,
	);
}

export async function lsRemoteRef(cwd: string, remoteUrl: string, ref: string): Promise<string | undefined> {
	const extraEnv = gitFetchAuthEnv(remoteUrl);
	const res = await gitRaw(cwd, ["ls-remote", remoteUrl, ref], extraEnv ? { extraEnv } : undefined);
	if (res.code !== 0) return undefined;
	for (const line of res.stdout.split("\n")) {
		const [sha, refName] = line.trim().split(/\s+/);
		if (refName === ref && sha && /^[0-9a-f]{40}$/i.test(sha)) return sha.toLowerCase();
	}
	return undefined;
}

export async function revParse(cwd: string, rev: string): Promise<string> {
	return (await git(cwd, ["rev-parse", "--verify", "--quiet", `${rev}^{commit}`])).trim();
}

export async function hasCommit(cwd: string, rev: string): Promise<boolean> {
	return (await gitRaw(cwd, ["cat-file", "-e", "--end-of-options", `${rev}^{commit}`])).code === 0;
}

export async function isAncestor(cwd: string, ancestor: string, descendant: string): Promise<boolean> {
	return (await gitRaw(cwd, ["merge-base", "--is-ancestor", "--end-of-options", ancestor, descendant])).code === 0;
}
