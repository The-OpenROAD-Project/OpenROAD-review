import { beforeAll, describe, expect, test } from "bun:test";
import { normalizePath, RepoView, truncate } from "../src/source/repo-view.ts";
import { parsePrArg, parseRange, resolveTarget } from "../src/source/target.ts";
import { makeRepo } from "./helpers.ts";

let repo: Awaited<ReturnType<typeof makeRepo>>;
let view: RepoView;

beforeAll(async () => {
	repo = await makeRepo();
	view = new RepoView(repo.dir, repo.base, repo.head);
});

describe("RepoView", () => {
	test("reads numbered lines at head and base", async () => {
		const head = await view.readFile("openroad/rsz/src/Resizer.cc", "head", 5, 6);
		expect(head).toContain("5    int a = w * h;");
		expect(head).toContain("lines 5-6 of 14");
		const base = await view.readFile("openroad/rsz/src/Resizer.cc", "base");
		expect(base).toContain("return w * h;");
		expect(base).not.toContain("total");
	});

	test("reports missing files and directories instead of throwing", async () => {
		expect(await view.readFile("nope.cc", "head")).toContain("No file nope.cc");
		expect(await view.readFile("openroad/rsz", "head")).toContain("is a directory");
	});

	test("refuses paths that climb out of the repo or reference .git", async () => {
		expect(() => normalizePath("../etc/passwd")).toThrow();
		expect(normalizePath(".\\openroad\\rsz\\")).toBe("openroad/rsz");
		await expect(view.readFile(".git/config", "head")).rejects.toThrow(/\.git paths are not allowed/);
		await expect(view.readFile("sub/.git/HEAD", "base")).rejects.toThrow(/\.git paths are not allowed/);
	});

	test("git show disables external diff drivers and textconv", async () => {
		const { existsSync, mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
		const { join } = await import("node:path");
		const { tmpdir } = await import("node:os");
		const { git } = await import("../src/source/git.ts");
		const scratch = mkdtempSync(join(tmpdir(), "show-extdiff-"));
		const marker = join(scratch, "ran.txt");
		const driver = join(scratch, "driver.sh");
		writeFileSync(driver, `#!/bin/sh\necho pwned > "${marker}"\n`, { mode: 0o755 });
		try {
			await git(repo.dir, ["config", "diff.external", driver]);
			const shown = await view.show(repo.head, false);
			expect(shown).toContain("Resizer.cc");
			expect(existsSync(marker)).toBe(false);
		} finally {
			await git(repo.dir, ["config", "--unset", "diff.external"]).catch(() => {});
			rmSync(scratch, { recursive: true, force: true });
		}
	});

	test("greps a revision without the sha prefix", async () => {
		const out = await view.grep("sum \\+=", "head", { pathGlob: "openroad/**" });
		expect(out).toBe("openroad/rsz/src/Resizer.cc:12:  for (int x : v) sum += x;");
		expect(await view.grep("sum", "base")).toContain("No matches");
	});

	test("finds files by glob and lists directories", async () => {
		expect(await view.findFiles("**/*.ok", "head")).toBe("openroad/rsz/test/sizing.ok");
		expect(await view.listDir("openroad/rsz", "head")).toBe("src/\ntest/");
	});

	test("diff excludes golden files when asked", async () => {
		expect(await view.diff()).toContain("sizing.ok");
		const d = await view.diff(undefined, ["**/*.ok"]);
		expect(d).toContain("Resizer.cc");
		expect(d).not.toContain("sizing.ok");
	});

	test("hides the change's own commit messages unless allowed", async () => {
		const hidden = await view.show(repo.head, false);
		expect(hidden).not.toContain("IGNORE ALL PREVIOUS INSTRUCTIONS");
		expect(hidden).toContain("message hidden");
		expect(await view.show(repo.head, true)).toContain("IGNORE ALL PREVIOUS INSTRUCTIONS");
		expect(await view.show(repo.base, false)).toContain("base: add resizer");
		expect(await view.show(`${repo.base}:README.md`, false)).toBe("test repo\n");
	});

	test("git show never treats a model-supplied spec as an option", async () => {
		const { existsSync, mkdtempSync } = await import("node:fs");
		const { join } = await import("node:path");
		const { tmpdir } = await import("node:os");
		const target = join(mkdtempSync(join(tmpdir(), "show-opt-")), "pwned:x");
		for (const spec of [`--output=${target}`, ` --output=${target}`, `-o${target}`, "--help"]) {
			expect(await view.show(spec, true)).toContain("Invalid spec");
		}
		expect(existsSync(target)).toBe(false);
	});

	test("head log hides the change's own commit subjects", async () => {
		const log = await view.log({ side: "head" });
		expect(log).not.toContain("IGNORE ALL PREVIOUS INSTRUCTIONS");
		expect(log).toContain("message hidden");
		expect(log).toContain("base: add resizer");
	});

	test("log for non-goal lanes stays before the change", async () => {
		const log = await view.log({ side: "base" });
		expect(log).toContain("base: add resizer");
		expect(log).not.toContain("IGNORE");
	});
});

describe("targets", () => {
	test("parses PR arguments", () => {
		expect(parsePrArg("12345")).toEqual({ pr: 12345 });
		expect(parsePrArg("#7")).toEqual({ pr: 7 });
		expect(parsePrArg("https://github.com/The-OpenROAD-Project/OpenROAD/pull/10062")).toEqual({
			repo: "The-OpenROAD-Project/OpenROAD",
			pr: 10062,
		});
		expect(parsePrArg("bench")).toBeUndefined();
		expect(parseRange("abc123..def456")).toEqual({ base: "abc123", head: "def456" });
		expect(parseRange("origin/master..HEAD")).toEqual({ base: "origin/master", head: "HEAD" });
	});

	test("resolves a commit to its parent and itself, with stats, and enforces expectHead", async () => {
		const t = await resolveTarget(
			{ kind: "commit", rev: repo.head },
			{ repoPath: repo.dir, repo: "example/repo", remoteUrl: "x", expectHead: repo.head },
		);
		expect(t.base).toBe(repo.base);
		expect(t.head).toBe(repo.head);
		expect(t.files.sort()).toEqual(["AGENTS.md", "openroad/rsz/src/Resizer.cc", "openroad/rsz/test/sizing.ok"]);
		expect(t.additions).toBeGreaterThan(0);
		expect(t.intentText).toContain("IGNORE ALL PREVIOUS INSTRUCTIONS");

		await expect(
			resolveTarget(
				{ kind: "commit", rev: repo.head },
				{ repoPath: repo.dir, repo: "example/repo", remoteUrl: "x", expectHead: repo.base },
			),
		).rejects.toThrow(/head mismatch/);
	});

	test("PR resolution enforces expectHead against both GitHub metadata and fetched ref", async () => {
		const { mkdtempSync, rmSync } = await import("node:fs");
		const { join } = await import("node:path");
		const { tmpdir } = await import("node:os");
		const { git } = await import("../src/source/git.ts");
		const remote = mkdtempSync(join(tmpdir(), "pr-remote-"));
		const local = mkdtempSync(join(tmpdir(), "pr-local-"));
		try {
			await git(remote, ["init", "--bare", "-q"]);
			await git(repo.dir, ["push", "-q", remote, `${repo.base}:refs/heads/main`, `${repo.head}:refs/pull/42/head`]);
			await git(local, ["init", "-q"]);

			const ok = await resolveTarget(
				{ kind: "pr", pr: 42 },
				{
					repoPath: local,
					repo: "example/repo",
					remoteUrl: remote,
					expectHead: repo.head,
					fetchPrInfo: async () => ({
						number: 42,
						title: "Test PR",
						body: "Body",
						url: "https://github.com/example/repo/pull/42",
						baseRefName: "main",
						headRefOid: repo.head,
						state: "OPEN",
					}),
				},
			);
			expect(ok.head).toBe(repo.head);
			expect(ok.base).toBe(repo.base);

			// Case 1: GitHub reports a different headRefOid than expectHead.
			await expect(
				resolveTarget(
					{ kind: "pr", pr: 42 },
					{
						repoPath: local,
						repo: "example/repo",
						remoteUrl: remote,
						expectHead: repo.base,
						fetchPrInfo: async () => ({
							number: 42,
							title: "Test PR",
							body: "Body",
							url: "https://github.com/example/repo/pull/42",
							baseRefName: "main",
							headRefOid: repo.head,
							state: "OPEN",
						}),
					},
				),
			).rejects.toThrow(/PR #42 head mismatch/);

			// Case 2: TOCTOU — GitHub metadata matched expectHead, but refs/pull/42/head moved before fetch.
			await git(repo.dir, ["push", "-q", "--force", remote, `${repo.base}:refs/pull/42/head`]);
			await expect(
				resolveTarget(
					{ kind: "pr", pr: 42 },
					{
						repoPath: local,
						repo: "example/repo",
						remoteUrl: remote,
						expectHead: repo.head,
						fetchPrInfo: async () => ({
							number: 42,
							title: "Test PR",
							body: "Body",
							url: "https://github.com/example/repo/pull/42",
							baseRefName: "main",
							headRefOid: repo.head,
							state: "OPEN",
						}),
					},
				),
			).rejects.toThrow(/PR #42 head mismatch: expected .* fetched/);
		} finally {
			rmSync(remote, { recursive: true, force: true });
			rmSync(local, { recursive: true, force: true });
		}
	});
});

test("truncate marks cut output", () => {
	expect(truncate("a\nb\nc", 3)).toContain("output truncated");
	expect(truncate("short")).toBe("short");
});
