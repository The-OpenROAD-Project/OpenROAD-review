import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildTurn0Context, extensionPathspecs, extractModifiedSymbols } from "../src/core/turn0.ts";
import { git, gitRaw } from "../src/source/git.ts";
import { RepoView } from "../src/source/repo-view.ts";

async function commit(dir: string, files: Record<string, string>, msg: string): Promise<string> {
	for (const [p, content] of Object.entries(files)) {
		mkdirSync(dirname(join(dir, p)), { recursive: true });
		writeFileSync(join(dir, p), content);
	}
	await git(dir, ["add", "-A"]);
	await git(dir, ["-c", "user.name=Test", "-c", "user.email=t@example.com", "commit", "-q", "-m", msg]);
	return (await git(dir, ["rev-parse", "HEAD"])).trim();
}

describe("Turn-0 context bundle", () => {
	let dir: string;
	let base: string;
	let head: string;
	let view: RepoView;

	beforeAll(async () => {
		dir = mkdtempSync(join(tmpdir(), "or-turn0-test-"));
		await git(dir, ["init", "-q", "-b", "main"]);
		// Enable color.grep=always in the fixture repo to verify Turn-0 suppresses ANSI escapes.
		await git(dir, ["config", "color.grep", "always"]);
		const filler = Array.from({ length: 12 }, (_, i) => `  int pad${i} = ${i};`).join("\n");
		const manyInternalRefs = Array.from({ length: 30 }, (_, i) => `  // computeArea ref ${i}`).join("\n");
		base = await commit(
			dir,
			{
				"src/calc.cc": [
					"int computeArea(int w, int h) {",
					"  int guard = w > 0 ? w : 0;",
					filler,
					manyInternalRefs,
					"  return guard * h;",
					"}",
					"",
				].join("\n"),
				"src/z_caller.cc": [
					"int computeArea(int w, int h);",
					"int totalArea(int w, int h) {",
					"  // ```fenced``` call to computeArea(w, h)",
					"  return computeArea(w, h) * 2;",
					"}",
					"",
				].join("\n"),
				"src/UPPER.CPP": "int upperCaller() { return computeArea(1, 2); }\n",
				"src/golden.ok": "computeArea old\n",
			},
			"base",
		);
		head = await commit(
			dir,
			{
				"src/calc.cc": [
					"int computeArea(int w, int h) {",
					"  int guard = w > 0 ? w : 0;",
					filler,
					manyInternalRefs,
					"  int prod = guard * h;",
					"  return prod;",
					"}",
					"",
				].join("\n"),
				"src/golden.ok": "computeArea new\n",
			},
			"head",
		);
		view = new RepoView(dir, base, head);
	});

	afterAll(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	test("extractModifiedSymbols handles nested C++, multi-line, single-line inline, and skips calls/forward decls/ReDoS", () => {
		const sample = [
			"diff --git a/src/a.cc b/src/a.cc",
			"+++ b/src/a.cc",
			"@@ -10,6 +10,8 @@ int previousFunction(int z)",
			" class dbNet;",
			" int actuallyModified(int x) {",
			"+  computeBonus(x);",
			"+  return compute_area(x, 1)",
			"+  raise ValueError(msg)",
			"+  await sendRequest(x)",
			"+  std::transform(v.begin(),",
			"+  switch (x) {",
			"+  foreach (item) {",
			"-int removedHelper(int y) {",
			"+void rsz::Resizer::repairDesign(double a,",
			"+  double b) {",
			"+int computeFree(",
			"+  int z) {",
			"+int inlineGetter() { return 1; }",
			`+${"a".repeat(60_000)}(x) {`,
		].join("\n");
		const started = performance.now();
		const syms = extractModifiedSymbols(sample);
		expect(performance.now() - started).toBeLessThan(500);
		expect(syms).toContain("actuallyModified");
		expect(syms).toContain("removedHelper");
		expect(syms).toContain("repairDesign");
		expect(syms).toContain("computeFree");
		expect(syms).toContain("inlineGetter");
		for (const bad of [
			"previousFunction",
			"dbNet",
			"compute_area",
			"ValueError",
			"sendRequest",
			"transform",
			"mputeBonus",
			"itch",
			"reach",
		]) {
			expect(syms).not.toContain(bad);
		}
	});

	test("extensionPathspecs skips golden/data extensions when a source family matches and uses case-insensitive globs", () => {
		const specs = extensionPathspecs(["src/calc.cc", "src/golden.ok", "test/a.def", "tests/fixtures/x.json"], [
			"tests/fixtures/**",
		]);
		expect(specs).toContain(":(icase,glob)**/*.cc");
		expect(specs).toContain(":(icase,glob)**/*.cpp");
		expect(specs.some((s) => s.includes(".ok") || s.includes(".def") || s.includes(".json"))).toBe(false);
	});

	test("expands -W context, ignores color.grep=always, widens fences, prioritizes external callers, and bounds growth/timeouts", async () => {
		const diff = await view.diff(undefined, ["**/*.ok"]);
		expect(diff).not.toContain("int guard = w > 0 ? w : 0;");

		const bundle = await buildTurn0Context(view, {
			files: ["src/calc.cc", "src/golden.ok"],
			exclude: ["**/*.ok"],
			diff,
			inlineDiffLimit: 150_000,
			budgetMs: 2_000,
		});

		// Enclosing function context brings in the guard without duplicating the file diff or including excluded files.
		expect(bundle.promptDiff).toContain("int guard = w > 0 ? w : 0;");
		expect(bundle.promptDiff.split("diff --git a/src/calc.cc").length - 1).toBe(1);
		expect(bundle.promptDiff).not.toContain("golden.ok");

		// Works under color.grep=always, widens fence past triple backticks, matches uppercase .CPP, and prioritizes external callers.
		expect(bundle.callersSection).toContain("````text");
		expect(bundle.callersSection).toContain("src/z_caller.cc:3:");
		expect(bundle.callersSection).toContain("src/z_caller.cc:4:");
		expect(bundle.callersSection).toContain("src/UPPER.CPP:1:");
		// 30 internal + 1 def + 3 z_caller + 1 UPPER.CPP = 35 total matches; 12 picked => 23 omitted.
		expect(bundle.callersSection).toContain("23 more matches");

		// inlineDiffLimit cap keeps original -U5 diff, and maxCallerChars bounds the full rendered section including header.
		const capped = await buildTurn0Context(view, {
			files: ["src/calc.cc"],
			exclude: ["**/*.ok"],
			diff,
			inlineDiffLimit: diff.length,
			budgetMs: 2_000,
			maxCallerChars: 200,
		});
		expect(capped.promptDiff).toBe(diff);
		expect(capped.callersSection.length).toBeLessThanOrEqual(200);

		// Budget 0 cleanly falls back to the original diff with no caller section.
		const fallback = await buildTurn0Context(view, {
			files: ["src/calc.cc"],
			exclude: ["**/*.ok"],
			diff,
			inlineDiffLimit: 150_000,
			budgetMs: 0,
		});
		expect(fallback.promptDiff).toBe(diff);
		expect(fallback.callersSection).toBe("");

		// gitRaw maxOutputBytes marks truncated=true and caps stdout; timeout kills a real subprocess with exit 124.
		const cappedGit = await gitRaw(dir, ["diff", "--no-color", "-W", base, head], { maxOutputBytes: 40 });
		expect(cappedGit.truncated).toBe(true);
		expect(cappedGit.stdout.length).toBeLessThanOrEqual(40);

		const timedOut = await gitRaw(dir, ["-c", "alias.hang=!sleep 0.5", "hang"], { timeoutMs: 50 });
		expect(timedOut.code).toBe(124);
	});

	test("preserves both deletion and creation hunks on a symlink-to-file typechange", async () => {
		const tcDir = mkdtempSync(join(tmpdir(), "or-turn0-typechange-"));
		try {
			await git(tcDir, ["init", "-q", "-b", "main"]);
			symlinkSync("target.txt", join(tcDir, "link.cc"));
			await git(tcDir, ["add", "-A"]);
			await git(tcDir, ["-c", "user.name=Test", "-c", "user.email=t@example.com", "commit", "-q", "-m", "base"]);
			const tcBase = (await git(tcDir, ["rev-parse", "HEAD"])).trim();

			unlinkSync(join(tcDir, "link.cc"));
			const tcHead = await commit(
				tcDir,
				{
					"link.cc": Array.from({ length: 12 }, (_, i) => `int v${i} = ${i};`).join("\n") + "\n",
				},
				"replace symlink with regular file",
			);
			const tcView = new RepoView(tcDir, tcBase, tcHead);
			const diff = await tcView.diff();
			expect(diff).toContain("deleted file mode 120000");
			expect(diff).toContain("new file mode 100644");

			const bundle = await buildTurn0Context(tcView, {
				files: ["link.cc"],
				exclude: [],
				diff,
				inlineDiffLimit: 150_000,
				budgetMs: 2_000,
			});
			expect(bundle.promptDiff).toContain("deleted file mode 120000");
			expect(bundle.promptDiff).toContain("new file mode 100644");
			expect(bundle.promptDiff.split("new file mode 100644").length - 1).toBe(1);
		} finally {
			rmSync(tcDir, { recursive: true, force: true });
		}
	});
});
