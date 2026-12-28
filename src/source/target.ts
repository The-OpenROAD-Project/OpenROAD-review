/**
 * Turns what the user asked to review (a PR number or URL, a commit, a range)
 * into a base and head commit in the local clone. PR refs are fetched from the
 * profile's upstream URL into `refs/openroad-review/…`, never from `origin`, because a
 * clone's `origin` is often a fork.
 */
import type { Target } from "../core/schema.ts";
import {
	deepenShallowHistory,
	git,
	gitFetchAuthEnv,
	gitRaw,
	hasCommit,
	isShallowRepo,
	lsRemoteRef,
	readShallowCommits,
	revParse,
	type ShallowDeepenTarget,
} from "./git.ts";

export type TargetSpec =
	| { kind: "pr"; pr: number; repo?: string }
	| { kind: "commit"; rev: string }
	| { kind: "range"; base: string; head: string };

export interface ResolvedTarget extends Target {
	/** PR title and body, or commit messages. Untrusted: only the goal lane sees it. */
	intentText: string;
	/** Trusted upstream remote + refspecs for on-demand shallow history deepening (e.g. git blame). */
	deepen?: ShallowDeepenTarget;
}

/** Parses `12345`, `#12345`, a PR URL, `--commit` or `A..B`. */
export function parsePrArg(arg: string): { pr: number; repo?: string } | undefined {
	const url = arg.match(/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/);
	if (url) return { repo: url[1], pr: Number(url[2]) };
	const num = arg.match(/^#?(\d+)$/);
	return num ? { pr: Number(num[1]) } : undefined;
}

export function parseRange(arg: string): { base: string; head: string } | undefined {
	const m = arg.match(/^([^.]+)\.\.(\.)?([^.]+)$/);
	return m ? { base: m[1]!, head: m[3]! } : undefined;
}

const SHALLOW_FETCH_DEPTH = 100;
const DEEPEN_STEPS = [200, 500, 1500] as const;

async function fetchFrom(repoPath: string, url: string, refspecs: string[], extraArgs: string[] = []): Promise<void> {
	await git(repoPath, ["fetch", "--no-tags", "--quiet", ...extraArgs, url, ...refspecs], gitFetchAuthEnv(url));
}

async function tryMergeBase(repoPath: string, baseTip: string, head: string): Promise<string | undefined> {
	const res = await gitRaw(repoPath, ["merge-base", baseTip, head]);
	if (res.code !== 0) return undefined;
	const sha = res.stdout.trim();
	return sha || undefined;
}

async function isExactMergeBase(
	repoPath: string,
	baseTip: string,
	head: string,
	mergeBase: string,
): Promise<boolean> {
	const shallow = await readShallowCommits(repoPath);
	if (shallow.size === 0) return true;
	const [baseTipSha, headSha] = await Promise.all([revParse(repoPath, baseTip), revParse(repoPath, head)]);
	const mb = mergeBase.toLowerCase();
	// If mergeBase is already baseTip or head itself, no commit behind a shallow
	// boundary on the other branch can be a strictly newer common ancestor.
	if (mb === baseTipSha.toLowerCase() || mb === headSha.toLowerCase()) return true;
	// Any shallow boundary commit reachable from baseTip or head that is NOT an
	// ancestor of mergeBase could hide a newer common ancestor behind its cut parents.
	const res = await gitRaw(repoPath, ["rev-list", "--max-parents=0", `^${mergeBase}`, baseTip, head]);
	if (res.code !== 0) return false;
	for (const line of res.stdout.split("\n")) {
		const sha = line.trim().toLowerCase();
		if (sha && shallow.has(sha)) return false;
	}
	return true;
}

/**
 * Computes `merge-base` between `baseTip` and `head`. When running in a shallow
 * clone and the common ancestor lies past or could be hidden behind a shallow
 * boundary, iteratively deepens history on demand (falling back to `--unshallow`).
 */
async function resolveMergeBase(
	repoPath: string,
	baseTip: string,
	head: string,
	deepen: ShallowDeepenTarget | undefined,
): Promise<string> {
	const verified = async (): Promise<string | undefined> => {
		const found = await tryMergeBase(repoPath, baseTip, head);
		if (!found) return undefined;
		return (await isExactMergeBase(repoPath, baseTip, head, found)) ? found : undefined;
	};

	const existing = await verified();
	if (existing) return existing;

	let lastErr = "";
	if (deepen && (await isShallowRepo(repoPath))) {
		for (const step of DEEPEN_STEPS) {
			const res = await deepenShallowHistory(repoPath, deepen, step);
			if (res.code === 0) {
				const found = await verified();
				if (found) return found;
			} else if (res.stderr.trim()) {
				lastErr = res.stderr.trim();
			}
			if (!(await isShallowRepo(repoPath))) break;
		}
		if (await isShallowRepo(repoPath)) {
			const res = await deepenShallowHistory(repoPath, deepen, "unshallow");
			if (res.code !== 0 && res.stderr.trim()) lastErr = res.stderr.trim();
		}
	}
	const finalBase = await verified();
	if (finalBase) return finalBase;
	if (await isShallowRepo(repoPath)) {
		throw new Error(
			`Could not verify exact merge-base between ${baseTip} and ${head} across shallow boundary${lastErr ? `: ${lastErr}` : "."}`,
		);
	}
	return (await git(repoPath, ["merge-base", baseTip, head])).trim();
}

async function ensureCommit(repoPath: string, remoteUrl: string | undefined, rev: string): Promise<void> {
	if (await hasCommit(repoPath, rev)) return;
	if (!remoteUrl || !/^[0-9a-f]{7,40}$/i.test(rev)) throw new Error(`Unknown revision ${rev} in ${repoPath}`);
	await fetchFrom(repoPath, remoteUrl, [rev]);
}

async function diffStats(repoPath: string, base: string, head: string) {
	const out = await git(repoPath, ["diff", "--numstat", "-z", base, head]);
	const files: string[] = [];
	let additions = 0;
	let deletions = 0;
	// -z numstat: "add\tdel\tpath\0", or "add\tdel\t\0old\0new\0" for renames.
	const parts = out.split("\0");
	for (let i = 0; i < parts.length; i++) {
		const rec = parts[i];
		if (!rec) continue;
		const [a, d, path] = rec.split("\t");
		additions += Number(a) || 0;
		deletions += Number(d) || 0;
		if (path) files.push(path);
		else {
			i += 2;
			files.push(parts[i]!);
		}
	}
	return { files, additions, deletions };
}

export interface GhPr {
	number: number;
	title: string;
	body: string;
	url: string;
	baseRefName: string;
	headRefOid: string;
	state: string;
	mergeCommit?: { oid: string } | null;
}

async function ghPrView(repo: string, pr: number): Promise<GhPr> {
	const proc = Bun.spawn(
		["gh", "pr", "view", String(pr), "--repo", repo, "--json", "number,title,body,url,baseRefName,headRefOid,state,mergeCommit"],
		{ stdout: "pipe", stderr: "pipe", stdin: "ignore" },
	);
	const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
	if (code !== 0) throw new Error(`gh pr view ${pr} --repo ${repo} failed: ${err.trim()}`);
	return JSON.parse(out) as GhPr;
}

/** The PR head and base branch tip when both are already in the clone. */
async function localPrRefs(repoPath: string, info: GhPr): Promise<{ head: string; base: string } | undefined> {
	if (!(await hasCommit(repoPath, info.headRefOid))) return undefined;
	for (const ref of [`refs/remotes/origin/${info.baseRefName}`, `refs/heads/${info.baseRefName}`]) {
		try {
			return { head: info.headRefOid, base: await revParse(repoPath, ref) };
		} catch {
			// try the next candidate
		}
	}
	return undefined;
}

export async function resolveTarget(
	spec: TargetSpec,
	ctx: {
		repoPath: string;
		repo: string;
		remoteUrl?: string;
		strictRepo?: boolean;
		expectHead?: string;
		/** Known PR base commit SHA (e.g. from the action gate) so CI skips duplicate fetches when local. */
		baseSha?: string;
		/** Override for tests so PR resolution can be exercised without invoking `gh`. */
		fetchPrInfo?: (repo: string, pr: number) => Promise<GhPr>;
	},
): Promise<ResolvedTarget> {
	const { repoPath } = ctx;
	const expectedHead = ctx.expectHead?.trim().toLowerCase();
	const knownBaseSha = ctx.baseSha?.trim();
	if (spec.kind === "pr") {
		const repo = spec.repo ?? ctx.repo;
		if (ctx.strictRepo && repo.toLowerCase() !== ctx.repo.toLowerCase())
			throw new Error(`PR is in ${repo}, but the profile reviews ${ctx.repo}.`);
		if (!repo.includes("/"))
			throw new Error(`Cannot determine GitHub owner/repo for PR #${spec.pr}; pass a full PR URL, configure a GitHub remote, or pass --profile.`);
		const remoteUrl =
			spec.repo && spec.repo.toLowerCase() !== ctx.repo.toLowerCase()
				? `https://github.com/${repo}.git`
				: (ctx.remoteUrl ?? `https://github.com/${repo}.git`);
		const info = await (ctx.fetchPrInfo ?? ghPrView)(repo, spec.pr);
		if (expectedHead && info.headRefOid.toLowerCase() !== expectedHead) {
			throw new Error(
				`PR #${spec.pr} head mismatch: expected ${expectedHead}, but GitHub reports ${info.headRefOid}.`,
			);
		}
		const headRef = `refs/openroad-review/pr/${spec.pr}`;
		const baseRef = `refs/openroad-review/base/${info.baseRefName}`;
		const headLocal = await hasCommit(repoPath, info.headRefOid);
		const baseLocal = knownBaseSha ? await hasCommit(repoPath, knownBaseSha) : false;
		const merged = info.state === "MERGED" && info.mergeCommit ? info.mergeCommit.oid : undefined;
		const mergeCommitLocal = !merged || (await hasCommit(repoPath, merged));
		// Never pass --depth to a full clone (Git would convert a complete clone into a shallow one).
		const shallowFetchArgs = (await isShallowRepo(repoPath)) ? [`--depth=${SHALLOW_FETCH_DEPTH}`] : [];

		let useFastPath = Boolean(knownBaseSha && headLocal && mergeCommitLocal);
		if (useFastPath) {
			// Independently verify the remote PR ref via ls-remote (downloads no objects)
			// so a fast-path checkout still detects a PR head that moved after gh pr view.
			const remoteHead = await lsRemoteRef(repoPath, remoteUrl, `refs/pull/${spec.pr}/head`);
			if (!remoteHead) {
				// Fail closed on fast path: fall through to standard fetch (which has localPrRefs fallback).
				useFastPath = false;
			} else {
				if (expectedHead && remoteHead !== expectedHead) {
					throw new Error(
						`PR #${spec.pr} head mismatch: expected ${expectedHead}, but fetched ${remoteHead}.`,
					);
				}
				if (!expectedHead && remoteHead !== info.headRefOid.toLowerCase()) {
					useFastPath = false;
				}
			}
		}

		if (useFastPath && knownBaseSha && baseLocal) {
			// Both commits are already present from the action's checkout; skip duplicate fetch.
			await git(repoPath, ["update-ref", headRef, info.headRefOid]);
			await git(repoPath, ["update-ref", baseRef, knownBaseSha]);
		} else if (useFastPath && knownBaseSha && !baseLocal) {
			// Head is already checked out locally; fetch only the requested base commit.
			await git(repoPath, ["update-ref", headRef, info.headRefOid]);
			try {
				await fetchFrom(repoPath, remoteUrl, [knownBaseSha], shallowFetchArgs);
			} catch {
				// Some servers disallow raw SHA wants; fall back to fetching the base branch tip.
				try {
					await fetchFrom(repoPath, remoteUrl, [`+refs/heads/${info.baseRefName}:${baseRef}`], shallowFetchArgs);
				} catch {
					// Checked below via hasCommit(knownBaseSha).
				}
			}
			if (!(await hasCommit(repoPath, knownBaseSha))) {
				throw new Error(
					`PR #${spec.pr} base commit ${knownBaseSha} could not be resolved from ${remoteUrl}.`,
				);
			}
			await git(repoPath, ["update-ref", baseRef, knownBaseSha]);
		} else {
			try {
				await fetchFrom(repoPath, remoteUrl, [
					`+refs/pull/${spec.pr}/head:${headRef}`,
					`+refs/heads/${info.baseRefName}:${baseRef}`,
				]);
			} catch (err) {
				// A CI checkout of a private repository usually has no stored
				// credentials, but it already holds the PR head and the base branch.
				const local = await localPrRefs(repoPath, info);
				if (!local) throw err;
				await git(repoPath, ["update-ref", headRef, local.head]);
				await git(repoPath, ["update-ref", baseRef, local.base]);
			}
			if (knownBaseSha) {
				if (!(await hasCommit(repoPath, knownBaseSha))) {
					try {
						await fetchFrom(repoPath, remoteUrl, [knownBaseSha], shallowFetchArgs);
					} catch {
						// Checked below.
					}
				}
				if (!(await hasCommit(repoPath, knownBaseSha))) {
					throw new Error(
						`PR #${spec.pr} base commit ${knownBaseSha} could not be resolved from ${remoteUrl}.`,
					);
				}
				await git(repoPath, ["update-ref", baseRef, knownBaseSha]);
			}
		}
		const head = await revParse(repoPath, headRef);
		if (expectedHead && head.toLowerCase() !== expectedHead) {
			throw new Error(
				`PR #${spec.pr} head mismatch: expected ${expectedHead}, but fetched ${head}.`,
			);
		}
		if (!expectedHead && head !== info.headRefOid)
			console.warn(`note: fetched head ${head.slice(0, 12)} differs from GitHub's ${info.headRefOid.slice(0, 12)}; reviewing the fetched one.`);
		// The diff GitHub shows: from the merge-base with the base branch. Once
		// merged, the base branch contains head, so measure from the branch as it
		// was just before the merge (the merge commit's first parent).
		const baseTip = merged ? `${merged}^1` : baseRef;
		const deepen: ShallowDeepenTarget = {
			remoteUrl,
			refspecs: [
				`+refs/pull/${spec.pr}/head:refs/openroad-review/deepen-pr-${spec.pr}`,
				`+refs/heads/${info.baseRefName}:refs/openroad-review/deepen-base-${info.baseRefName}`,
			],
		};
		const base = await resolveMergeBase(repoPath, baseTip, head, deepen);
		const stats = await diffStats(repoPath, base, head);
		return {
			kind: "pr",
			repo,
			pr: spec.pr,
			title: info.title,
			url: info.url,
			base,
			head,
			...stats,
			intentText: `Title: ${info.title}\n\n${info.body ?? ""}`.trim(),
			deepen,
		};
	}

	const [baseRev, headRev] = spec.kind === "commit" ? [`${spec.rev}^`, spec.rev] : [spec.base, spec.head];
	await ensureCommit(repoPath, ctx.remoteUrl, spec.kind === "commit" ? spec.rev : spec.head);
	if (spec.kind === "range") await ensureCommit(repoPath, ctx.remoteUrl, spec.base);
	const head = await revParse(repoPath, headRev);
	if (expectedHead && head.toLowerCase() !== expectedHead) {
		throw new Error(`Target head mismatch: expected ${expectedHead}, got ${head}.`);
	}
	const base = await revParse(repoPath, baseRev);
	const stats = await diffStats(repoPath, base, head);
	const messages = await gitRaw(repoPath, ["log", "--format=%B%n---", `${base}..${head}`]);
	const subject = (await git(repoPath, ["log", "-1", "--format=%s", head])).trim();
	return {
		kind: spec.kind,
		repo: ctx.repo,
		title: subject,
		base,
		head,
		...stats,
		intentText: messages.stdout.trim(),
	};
}
