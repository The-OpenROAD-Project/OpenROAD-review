/** Runs git with an argument array: no shell, so it behaves the same on Windows and Linux. */

export interface GitResult {
	stdout: string;
	stderr: string;
	code: number;
}

export class GitError extends Error {
	constructor(
		readonly args: string[],
		readonly result: GitResult,
	) {
		super(`git ${args.join(" ")} failed (${result.code}): ${result.stderr.trim() || result.stdout.trim()}`);
	}
}

export async function gitRaw(cwd: string, args: string[]): Promise<GitResult> {
	const proc = Bun.spawn(["git", "-c", "core.quotepath=off", ...args], {
		cwd,
		stdout: "pipe",
		stderr: "pipe",
		stdin: "ignore",
		env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
	});
	const [stdout, stderr, code] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	return { stdout, stderr, code };
}

/** Runs git and throws on a non-zero exit. */
export async function git(cwd: string, args: string[]): Promise<string> {
	const result = await gitRaw(cwd, args);
	if (result.code !== 0) throw new GitError(args, result);
	return result.stdout;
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
