import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "../src/cli/config.ts";
import { canonicalPath, hygieneCheckIds, loadProfile, notesFor } from "../src/core/profile.ts";
import { fill } from "../src/core/review.ts";
import { FIXTURE_PROFILE } from "./helpers.ts";

describe("profile", () => {
	test("loads the manifest, lanes, hygiene checks and notes", () => {
		const p = loadProfile(FIXTURE_PROFILE);
		expect(p.name).toBe("fixture");
		expect(p.lanes.map((l) => l.id)).toEqual(["memory-numerics", "determinism"]);
		expect(p.lanes[0]!.brief).toContain("integer overflow");
		expect(p.hygieneChecks).toEqual(["tests", "qor-impact"]);
		expect(p.maintainers.map((m) => m.title)).toEqual(["dpl fixture", "rsz fixture"]);
		expect(p.fingerprint).toMatch(/^[0-9a-f]{16}$/);
	});

	test("selects module notes by changed paths", () => {
		const p = loadProfile(FIXTURE_PROFILE);
		expect(notesFor(p, ["openroad/rsz/src/Resizer.cc"]).map((n) => n.title)).toEqual(["rsz fixture"]);
		expect(notesFor(p, ["README.md"])).toEqual([]);
	});

	test("path aliases let current-layout globs match older revisions", () => {
		const p = { ...loadProfile(FIXTURE_PROFILE), pathAliases: { "src/": "openroad/" } };
		expect(canonicalPath(p, "src/rsz/src/Resizer.cc")).toBe("openroad/rsz/src/Resizer.cc");
		expect(canonicalPath(p, "openroad/rsz/x.cc")).toBe("openroad/rsz/x.cc");
		expect(notesFor(p, ["src/rsz/src/Resizer.cc"]).map((n) => n.title)).toEqual(["rsz fixture"]);
	});

	test("selects module notes by symbols on changed lines only", () => {
		const p = loadProfile(FIXTURE_PROFILE);
		const diff = ["--- a/x.cc", "+++ b/x.cc", "@@ -1 +1 @@", " DplGrid context;", "+  placeRow(1);"].join("\n");
		expect(notesFor(p, ["openroad/gpl/x.cc"], diff).map((n) => n.title)).toEqual(["dpl fixture"]);
		const contextOnly = ["--- a/x.cc", "+++ b/x.cc", "@@ -1 +1 @@", " placeRow(1);", "+int y;"].join("\n");
		expect(notesFor(p, ["openroad/gpl/x.cc"], contextOnly)).toEqual([]);
		expect(notesFor(p, ["openroad/gpl/x.cc"], "+  placeRows(1);")).toEqual([]);
	});

	test("hygiene ids come from level-2 headings only", () => {
		expect(hygieneCheckIds("# Title\n## a-b\ntext\n### not-this\n## c\n")).toEqual(["a-b", "c"]);
	});

	test("rejects an invalid manifest", () => {
		expect(() => loadProfile(join(FIXTURE_PROFILE, "lanes"))).toThrow(/profile file missing/);
	});

	const openroad = join(REPO_ROOT, "profiles", "openroad");
	test.if(existsSync(join(openroad, "profile.json")))("the bundled openroad profile loads and every lane file exists", () => {
		const p = loadProfile(openroad);
		expect(p.lanes.map((l) => l.id).sort()).toEqual(["determinism", "hier-netlist", "lifetime-state", "memory-numerics"]);
		expect(p.hygieneChecks.length).toBeGreaterThan(0);
		for (const n of p.maintainers) expect(n.paths.length).toBeGreaterThan(0);
	});
});

test("fill leaves unknown placeholders alone", () => {
	expect(fill("{{a}} {{b}}", { a: "x" })).toBe("x {{b}}");
});
