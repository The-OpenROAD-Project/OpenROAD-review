import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { git, gitFetchAuthEnv, hasCommit, isShallowRepo, readShallowCommits } from "../src/source/git.ts";
import { RepoView } from "../src/source/repo-view.ts";
import { resolveTarget } from "../src/source/target.ts";

async function commit(dir: string, files: Record<string, string>, msg: string): Promise<string> {
	for (const [p, content] of Object.entries(files)) {
		mkdirSync(dirname(join(dir, p)), { recursive: true });
		writeFileSync(join(dir, p), content);
	}
	await git(dir, ["add", "-A"]);
	await git(dir, ["-c", "user.name=Test", "-c", "user.email=t@example.com", "commit", "-q", "-m", msg]);
	return (await git(dir, ["rev-parse", "HEAD"])).trim();
}

describe("shallow checkout, baseSha skip-fetch, and on-demand deepen", () => {
	test("gitFetchAuthEnv resets inherited extraheader, preserves GIT_CONFIG_COUNT, and ignores bad server URLs", () => {
		const env = gitFetchAuthEnv("https://github.com/org/repo.git", {
			GH_TOKEN: "secret-tok",
			GIT_CONFIG_COUNT: "2",
			GITHUB_SERVER_URL: "not-a-valid-url",
		});
		expect(env).toBeDefined();
		expect(env!.GIT_CONFIG_COUNT).toBe("4");
		expect(env!.GIT_CONFIG_KEY_2).toBe("http.https://github.com/.extraheader");
		expect(env!.GIT_CONFIG_VALUE_2).toBe("");
		expect(env!.GIT_CONFIG_KEY_3).toBe("http.https://github.com/.extraheader");
		expect(env!.GIT_CONFIG_VALUE_3).toMatch(/^AUTHORIZATION: basic /);
		expect(gitFetchAuthEnv("http://github.com/org/repo.git", { GH_TOKEN: "t" })).toBeUndefined();
		// When GITHUB_SERVER_URL targets a GHES host, do not leak GH_TOKEN to github.com.
		expect(
			gitFetchAuthEnv("https://github.com/org/repo.git", {
				GH_TOKEN: "ghes-tok",
				GITHUB_SERVER_URL: "https://ghe.example.com",
			}),
		).toBeUndefined();
		const ghesEnv = gitFetchAuthEnv("https://ghe.example.com/org/repo.git", {
			GH_TOKEN: "ghes-tok",
			GITHUB_SERVER_URL: "https://ghe.example.com",
		});
		expect(ghesEnv?.GIT_CONFIG_KEY_1).toBe("http.https://ghe.example.com/.extraheader");
	});

	test("fast paths skip duplicate fetch, fetch base without shallowing full clones, and catch remote head races", async () => {
		const remote = mkdtempSync(join(tmpdir(), "or-fast-remote-"));
		const work = mkdtempSync(join(tmpdir(), "or-fast-work-"));
		const local = mkdtempSync(join(tmpdir(), "or-fast-local-"));
		try {
			await git(remote, ["init", "--bare", "-q", "-b", "main"]);
			await git(work, ["init", "-q", "-b", "main"]);
			const base = await commit(work, { "a.cc": "int f() { return 1; }\n" }, "base");
			await git(work, ["checkout", "-q", "-b", "pr", base]);
			const head = await commit(work, { "a.cc": "int f() { return 2; }\n" }, "head");
			const movedHead = await commit(work, { "a.cc": "int f() { return 3; }\n" }, "moved");
			await git(work, ["checkout", "-q", "main"]);
			const newerMain = await commit(work, { "main.txt": "newer\n" }, "newer main");
			await git(work, ["push", "-q", remote, `${newerMain}:refs/heads/main`, `${head}:refs/pull/17/head`]);

			// Fast path 1: local clone has base and head, NOT newerMain.
			await git(local, ["init", "-q"]);
			await git(local, ["fetch", "--no-tags", "--quiet", remote, `${head}:refs/heads/pr`]);
			expect(await hasCommit(local, newerMain)).toBe(false);
			const prInfo = {
				number: 17,
				title: "Fast local resolution",
				body: "Body",
				url: "https://github.com/org/repo/pull/17",
				baseRefName: "main",
				headRefOid: head,
				state: "OPEN",
			};

			const resolved1 = await resolveTarget(
				{ kind: "pr", pr: 17 },
				{
					repoPath: local,
					repo: "org/repo",
					remoteUrl: remote,
					expectHead: head,
					baseSha: base,
					fetchPrInfo: async () => prInfo,
				},
			);
			expect(resolved1.head).toBe(head);
			expect(resolved1.base).toBe(base);
			expect(resolved1.files).toEqual(["a.cc"]);
			// Proves no git fetch of refs/heads/main ran on fast path 1.
			expect(await hasCommit(local, newerMain)).toBe(false);

			// Fast path 2 happy path: head is local, newerMain is NOT local yet; must fetch newerMain without shallowing the full clone.
			const resolved2 = await resolveTarget(
				{ kind: "pr", pr: 17 },
				{
					repoPath: local,
					repo: "org/repo",
					remoteUrl: remote,
					expectHead: head,
					baseSha: newerMain,
					fetchPrInfo: async () => prInfo,
				},
			);
			expect(resolved2.head).toBe(head);
			expect(resolved2.base).toBe(base);
			expect(await hasCommit(local, newerMain)).toBe(true);
			expect(await isShallowRepo(local)).toBe(false);

			// TOCTOU race: remote refs/pull/17/head moved after gh pr view.
			await git(work, ["push", "-q", "--force", remote, `${movedHead}:refs/pull/17/head`]);
			await expect(
				resolveTarget(
					{ kind: "pr", pr: 17 },
					{
						repoPath: local,
						repo: "org/repo",
						remoteUrl: remote,
						expectHead: head,
						baseSha: base,
						fetchPrInfo: async () => prInfo,
					},
				),
			).rejects.toThrow(/PR #17 head mismatch/);

			const missingBase = "9".repeat(40);
			await expect(
				resolveTarget(
					{ kind: "pr", pr: 17 },
					{
						repoPath: local,
						repo: "org/repo",
						remoteUrl: remote,
						expectHead: head,
						baseSha: missingBase,
						fetchPrInfo: async () => prInfo,
					},
				),
			).rejects.toThrow(/PR #17 head mismatch/);

			// When remote head matches but explicit baseSha does not exist anywhere, fail clearly.
			await git(work, ["push", "-q", "--force", remote, `${head}:refs/pull/17/head`]);
			await expect(
				resolveTarget(
					{ kind: "pr", pr: 17 },
					{
						repoPath: local,
						repo: "org/repo",
						remoteUrl: remote,
						expectHead: head,
						baseSha: missingBase,
						fetchPrInfo: async () => prInfo,
					},
				),
			).rejects.toThrow(/base commit .* could not be resolved/);
		} finally {
			rmSync(remote, { recursive: true, force: true });
			rmSync(work, { recursive: true, force: true });
			rmSync(local, { recursive: true, force: true });
		}
	});

	test("deepens past a shallow merge boundary that hides a newer merge-base, and throws if deepening fails", async () => {
		const origin = mkdtempSync(join(tmpdir(), "or-shallow-origin-"));
		const work = mkdtempSync(join(tmpdir(), "or-shallow-work-"));
		const shallow = mkdtempSync(join(tmpdir(), "or-shallow-clone-"));
		try {
			await git(origin, ["init", "--bare", "-q", "-b", "main"]);
			await git(work, ["init", "-q", "-b", "main"]);
			const c0 = await commit(work, { "base.cc": "int v = 0;\n" }, "c0");
			let c5 = c0;
			for (let i = 1; i <= 5; i++) {
				c5 = await commit(work, { [`m${i}.cc`]: `int m${i} = ${i};\n` }, `m${i}`);
			}
			// Graph: c0 -> m1..m5 (c5) -> { p1..p3 -> prHead(parents: p3, c0), m6 -> mainTip(parents: m6, c0) }.
			// At depth=2, both tips reach c0 in 1 hop while c5 is behind the shallow boundary, so raw
			// `git merge-base` returns the stale ancestor c0 instead of the true merge-base c5.
			await git(work, ["checkout", "-q", "-b", "pr", c5]);
			for (let i = 1; i <= 3; i++) {
				await commit(work, { "pr.cc": `int p = ${i};\n` }, `p${i}`);
			}
			const prTree = (await git(work, ["rev-parse", "HEAD^{tree}"])).trim();
			const prHead = (
				await git(work, [
					"-c",
					"user.name=Test",
					"-c",
					"user.email=t@example.com",
					"commit-tree",
					prTree,
					"-p",
					(await git(work, ["rev-parse", "HEAD"])).trim(),
					"-p",
					c0,
					"-m",
					"pr merge with short path to c0",
				])
			).trim();
			await git(work, ["update-ref", "refs/heads/pr", prHead]);

			await git(work, ["checkout", "-q", "main"]);
			const m6 = await commit(work, { "m6.cc": "int m6 = 6;\n" }, "m6");
			const mainTree = (await git(work, ["rev-parse", "HEAD^{tree}"])).trim();
			const mainTip = (
				await git(work, [
					"-c",
					"user.name=Test",
					"-c",
					"user.email=t@example.com",
					"commit-tree",
					mainTree,
					"-p",
					m6,
					"-p",
					c0,
					"-m",
					"main merge with short path to c0",
				])
			).trim();
			await git(work, ["update-ref", "refs/heads/main", mainTip]);
			await git(work, ["push", "-q", origin, "main:refs/heads/main", "pr:refs/pull/9/head"]);

			expect((await git(work, ["merge-base", mainTip, prHead])).trim()).toBe(c5);

			await git(shallow, ["init", "-q"]);
			await git(shallow, ["fetch", "--no-tags", "--quiet", "--depth=2", `file://${origin}`, "refs/pull/9/head:refs/heads/pr"]);
			await git(shallow, ["fetch", "--no-tags", "--quiet", "--depth=2", `file://${origin}`, "refs/heads/main:refs/heads/main"]);
			await git(shallow, ["checkout", "-q", "--detach", prHead]);
			expect(await isShallowRepo(shallow)).toBe(true);
			expect((await git(shallow, ["merge-base", mainTip, prHead])).trim()).toBe(c0);

			// If deepening cannot reach the remote, resolveTarget must fail instead of returning stale c0.
			await expect(
				resolveTarget(
					{ kind: "pr", pr: 9 },
					{
						repoPath: shallow,
						repo: "org/repo",
						remoteUrl: join(shallow, "unreachable-remote"),
						expectHead: prHead,
						baseSha: mainTip,
						fetchPrInfo: async () => ({
							number: 9,
							title: "Unreachable shallow PR",
							body: "Body",
							url: "https://github.com/org/repo/pull/9",
							baseRefName: "main",
							headRefOid: prHead,
							state: "OPEN",
						}),
					},
				),
			).rejects.toThrow(/Could not verify exact merge-base/);

			// With the real upstream remote, deepening finds exact merge-base c5.
			const resolved = await resolveTarget(
				{ kind: "pr", pr: 9 },
				{
					repoPath: shallow,
					repo: "org/repo",
					remoteUrl: `file://${origin}`,
					expectHead: prHead,
					baseSha: mainTip,
					fetchPrInfo: async () => ({
						number: 9,
						title: "Merge-graph shallow PR",
						body: "Body",
						url: "https://github.com/org/repo/pull/9",
						baseRefName: "main",
						headRefOid: prHead,
						state: "OPEN",
					}),
				},
			);
			expect(resolved.head).toBe(prHead);
			expect(resolved.base).toBe(c5);
			expect(resolved.files).toEqual(["pr.cc"]);

			// When mergeBase already equals baseTip (e.g. a shallow PR branch that merged mainTip),
			// isExactMergeBase accepts it without deepening even if the remote is unreachable.
			const shallowMerged = mkdtempSync(join(tmpdir(), "or-shallow-merged-"));
			try {
				await git(work, ["checkout", "-q", "-b", "pr-merged", prHead]);
				const mergedPrTree = (await git(work, ["rev-parse", "HEAD^{tree}"])).trim();
				const mergedPrHead = (
					await git(work, [
						"-c",
						"user.name=Test",
						"-c",
						"user.email=t@example.com",
						"commit-tree",
						mergedPrTree,
						"-p",
						prHead,
						"-p",
						mainTip,
						"-m",
						"merge main into pr",
					])
				).trim();
				await git(work, ["update-ref", "refs/heads/pr-merged", mergedPrHead]);
				await git(work, ["push", "-q", origin, "pr-merged:refs/pull/10/head"]);

				await git(shallowMerged, ["init", "-q"]);
				await git(shallowMerged, [
					"fetch",
					"--no-tags",
					"--quiet",
					"--depth=2",
					`file://${origin}`,
					"refs/pull/10/head:refs/heads/pr-merged",
				]);
				await git(shallowMerged, ["checkout", "-q", "--detach", mergedPrHead]);
				const shallowBefore = await readShallowCommits(shallowMerged);
				expect(shallowBefore.size).toBeGreaterThan(0);
				expect((await git(shallowMerged, ["merge-base", mainTip, mergedPrHead])).trim()).toBe(mainTip);

				const resolvedExact = await resolveTarget(
					{ kind: "pr", pr: 10 },
					{
						repoPath: shallowMerged,
						repo: "org/repo",
						remoteUrl: `file://${origin}`,
						expectHead: mergedPrHead,
						baseSha: mainTip,
						fetchPrInfo: async () => ({
							number: 10,
							title: "PR with merged base tip",
							body: "Body",
							url: "https://github.com/org/repo/pull/10",
							baseRefName: "main",
							headRefOid: mergedPrHead,
							state: "OPEN",
						}),
					},
				);
				expect(resolvedExact.base).toBe(mainTip);
				expect(resolvedExact.head).toBe(mergedPrHead);
				// Proves no deepening or unshallowing ran because mergeBase === baseTip is already exact.
				expect(await readShallowCommits(shallowMerged)).toEqual(shallowBefore);
			} finally {
				rmSync(shallowMerged, { recursive: true, force: true });
			}
		} finally {
			rmSync(origin, { recursive: true, force: true });
			rmSync(work, { recursive: true, force: true });
			rmSync(shallow, { recursive: true, force: true });
		}
	});

	test("RepoView blame/log/show deepen from configured upstream (ignoring origin) and annotate incomplete shallow history", async () => {
		const upstream = mkdtempSync(join(tmpdir(), "or-blame-upstream-"));
		const work = mkdtempSync(join(tmpdir(), "or-blame-work-"));
		const shallow = mkdtempSync(join(tmpdir(), "or-blame-clone-"));
		try {
			await git(upstream, ["init", "--bare", "-q", "-b", "main"]);
			await git(work, ["init", "-q", "-b", "main"]);
			await commit(work, { "README.md": "root\n", "deleted.cc": "int gone = 1;\n" }, "c0");
			rmSync(join(work, "deleted.cc"));
			const c1 = await commit(work, { "a.cc": "int a = 1;\nint b = 2;\n" }, "c1");
			const c2 = await commit(work, { "other.cc": "int z = 0;\n" }, "c2");
			const c3 = await commit(work, { "a.cc": "int a = 1;\nint b = 3;\n" }, "c3");
			await git(work, ["push", "-q", upstream, "main:refs/heads/main"]);

			await git(shallow, ["init", "-q"]);
			await git(shallow, ["remote", "add", "origin", join(shallow, "broken-fork-origin")]);
			// Depth 2 fetches head (c3) and base (c2, shallow boundary); c1 and c0 lie behind the shallow boundary.
			await git(shallow, ["fetch", "--no-tags", "--quiet", "--depth=2", `file://${upstream}`, "refs/heads/main"]);
			await git(shallow, ["checkout", "-q", "--detach", "FETCH_HEAD"]);
			expect(await isShallowRepo(shallow)).toBe(true);

			// Without a deepen target, blame, log (including a path deleted before the boundary), and show annotate the shallow boundary.
			const noDeepen = new RepoView(shallow, c2, c3);
			expect(await noDeepen.blame("a.cc", 1, 2, "head")).toContain("shallow history boundary reached");
			expect(await noDeepen.log({ path: "README.md", side: "head" })).toContain("shallow history boundary reached");
			expect(await noDeepen.log({ path: "deleted.cc", side: "head" })).toContain("shallow history boundary reached");
			expect(await noDeepen.show(c2, true)).toContain("shallow history boundary");

			// Failed deepen also appends a note.
			const brokenDeepen = new RepoView(shallow, c2, c3, {
				remoteUrl: join(shallow, "missing-upstream"),
				refspecs: ["+refs/heads/main:refs/openroad-review/deepen-main"],
			});
			expect(await brokenDeepen.blame("a.cc", 1, 2, "head")).toContain("shallow history deepen failed");

			// Parallel blame + log (including deleted path) + show calls coalesce deepening and resolve full attribution/history from upstream.
			const view = new RepoView(shallow, c2, c3, {
				remoteUrl: `file://${upstream}`,
				refspecs: ["+refs/heads/main:refs/openroad-review/deepen-main"],
			});
			const [blamed, logged, deletedLog, shown] = await Promise.all([
				view.blame("a.cc", 1, 2, "head"),
				view.log({ path: "README.md", side: "head" }),
				view.log({ path: "deleted.cc", side: "head" }),
				view.show(c2, true),
			]);
			const blamedSha = blamed.match(/^([0-9a-f]{7,40})\b/m)?.[1];
			expect(blamedSha).toBeDefined();
			expect(c1.startsWith(blamedSha!)).toBe(true);
			expect(blamed).not.toMatch(/^\^/m);
			expect(logged).toContain("c0");
			expect(logged).not.toContain("shallow history");
			expect(deletedLog).toContain("c0");
			expect(deletedLog).not.toContain("shallow history");
			expect(shown).not.toContain("shallow history");
			expect(shown).toContain("other.cc");
			expect(shown).not.toContain("README.md");
		} finally {
			rmSync(upstream, { recursive: true, force: true });
			rmSync(work, { recursive: true, force: true });
			rmSync(shallow, { recursive: true, force: true });
		}
	});
});
