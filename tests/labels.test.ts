import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatCheckRunSummary } from "../src/action/finalize.ts";
import { renderMarkdown, renderSummary } from "../src/cli/render.ts";
import { formatLabelsPromptSection, normalizeSelectedLabels, parseLabelSpecs } from "../src/core/labels.ts";
import type { RunResult } from "../src/core/schema.ts";
import {
	addPullRequestLabels,
	fetchRepositoryLabels,
	filterExistingRepoLabels,
	type GhApiRunner,
	writePostedReceipt,
} from "../src/source/github-post.ts";

describe("parseLabelSpecs", () => {
	test("returns empty list when unset, blank, or comments only", () => {
		expect(parseLabelSpecs(undefined)).toEqual([]);
		expect(parseLabelSpecs("")).toEqual([]);
		expect(parseLabelSpecs("   \n\t  ")).toEqual([]);
		expect(parseLabelSpecs("# comment only\n")).toEqual([]);
	});

	test("parses comma-separated lists with or without trailing LF/CRLF newlines", () => {
		const expected = [
			{ name: "bug" },
			{ name: "enhancement" },
			{ name: "Memory" },
			{ name: "runtime" },
		];
		expect(parseLabelSpecs("bug, enhancement, Memory, runtime, memory")).toEqual(expected);
		expect(parseLabelSpecs("bug, enhancement, Memory, runtime\n")).toEqual(expected);
		expect(parseLabelSpecs("bug, enhancement, Memory, runtime\r\n")).toEqual(expected);
		expect(parseLabelSpecs("bug, enhancement\nMemory, runtime\n")).toEqual(expected);
	});

	test("preserves commas inside name: description hints on single or multiple lines", () => {
		expect(parseLabelSpecs("bug: Fixes a crash, hang, or wrong result")).toEqual([
			{ name: "bug", description: "Fixes a crash, hang, or wrong result" },
		]);
		const raw = `
# Extra PR labels
bug: Fixes incorrect behavior, crash, or regression
enhancement: Adds a new feature or capability
Memory: Reduces memory usage or fixes a leak
Runtime
`;
		expect(parseLabelSpecs(raw)).toEqual([
			{ name: "bug", description: "Fixes incorrect behavior, crash, or regression" },
			{ name: "enhancement", description: "Adds a new feature or capability" },
			{ name: "Memory", description: "Reduces memory usage or fixes a leak" },
			{ name: "Runtime" },
		]);
	});

	test("preserves colons without following space inside label names", () => {
		expect(parseLabelSpecs("type:bug: Fixes broken behavior\narea:ci")).toEqual([
			{ name: "type:bug", description: "Fixes broken behavior" },
			{ name: "area:ci" },
		]);
	});

	test("rejects duplicate label names with conflicting descriptions", () => {
		expect(() => parseLabelSpecs("type: bug\ntype: feature")).toThrow(/conflicting descriptions/);
	});

	test("rejects overly long, empty, control-character, or comma-containing label names", () => {
		expect(() => parseLabelSpecs("a".repeat(51))).toThrow(/at most 50 characters/);
		expect(() => parseLabelSpecs("bad\u0007label")).toThrow(/control characters/);
		expect(() => parseLabelSpecs(": missing name")).toThrow(/empty label name/);
		expect(() => parseLabelSpecs("bug, enhancement: Adds a feature")).toThrow(/commas are not allowed/);
	});
});

describe("normalizeSelectedLabels", () => {
	const specs = parseLabelSpecs("bug, enhancement, Memory, Runtime");

	test("maps case-insensitively to canonical allowlist names, deduplicates, and flags unknown labels", () => {
		expect(normalizeSelectedLabels(["memory", "BUG", "Memory", "size/XS", "autofix"], specs)).toEqual({
			valid: ["Memory", "bug"],
			invalid: ["size/XS", "autofix"],
		});
	});

	test("handles undefined and empty selections", () => {
		expect(normalizeSelectedLabels(undefined, specs)).toEqual({ valid: [], invalid: [] });
		expect(normalizeSelectedLabels([], specs)).toEqual({ valid: [], invalid: [] });
	});
});

describe("formatLabelsPromptSection", () => {
	test("returns empty string when no specs are configured", () => {
		expect(formatLabelsPromptSection([])).toBe("");
	});

	test("lists candidate labels with descriptions when present", () => {
		const section = formatLabelsPromptSection([
			{ name: "bug", description: "Fixes a crash or wrong result" },
			{ name: "Runtime" },
		]);
		expect(section).toContain("## Labels");
		expect(section).toContain("- `bug`: Fixes a crash or wrong result");
		expect(section).toContain("- `Runtime`");
		expect(section).toContain("strictly from the candidate list");
	});
});

describe("filterExistingRepoLabels and addPullRequestLabels", () => {
	test("intersects selected labels with existing repo labels using repo casing", () => {
		expect(
			filterExistingRepoLabels(["memory", "bug", "typo-label"], ["Bug", "Memory", "Runtime"]),
		).toEqual({
			applied: ["Memory", "Bug"],
			missing: ["typo-label"],
		});
	});

	test("merges multi-page label lists and adds only existing repo labels via gh api POST", async () => {
		const calls: Array<{ args: string[]; stdin?: string; timeoutMs?: number }> = [];
		const runGh: GhApiRunner = async (args, opts) => {
			calls.push({ args, stdin: opts?.stdin, timeoutMs: opts?.timeoutMs });
			if (args.includes("--paginate")) {
				return {
					stdout: JSON.stringify([[{ name: "bug" }], [{ name: "Memory" }, { name: "Runtime" }]]),
					stderr: "",
					code: 0,
				};
			}
			return { stdout: JSON.stringify([{ name: "bug" }, { name: "Memory" }]), stderr: "", code: 0 };
		};

		const res = await addPullRequestLabels("org/repo", 42, ["bug", "memory", "nonexistent"], {
			runGh,
			timeoutMs: 10_000,
		});
		expect(res).toEqual({ applied: ["bug", "Memory"], missing: ["nonexistent"] });
		expect(calls).toHaveLength(2);
		expect(calls[0]!.args).toEqual(["--paginate", "--slurp", "repos/org/repo/labels?per_page=100"]);
		expect(calls[0]!.timeoutMs).toBeGreaterThan(0);
		expect(calls[1]!.args).toEqual(["repos/org/repo/issues/42/labels", "--method", "POST", "--input", "-"]);
		expect(JSON.parse(calls[1]!.stdin!)).toEqual({ labels: ["bug", "Memory"] });

		// Empty label list makes zero gh calls.
		calls.length = 0;
		expect(await addPullRequestLabels("org/repo", 42, [], { runGh })).toEqual({ applied: [], missing: [] });
		expect(calls).toHaveLength(0);

		// When every selected label is missing from the repo, no POST call is made.
		const none = await addPullRequestLabels("org/repo", 42, ["nonexistent"], { runGh });
		expect(none).toEqual({ applied: [], missing: ["nonexistent"] });
		expect(calls).toHaveLength(1);
		expect(calls[0]!.args).toContain("--paginate");
	});

	test("surfaces non-zero gh exit codes from both label list and POST calls", async () => {
		const failList: GhApiRunner = async () => ({ stdout: "", stderr: "HTTP 403 Forbidden", code: 1 });
		await expect(fetchRepositoryLabels("org/repo", { runGh: failList })).rejects.toThrow(/HTTP 403 Forbidden/);

		const failPost: GhApiRunner = async (args) => {
			if (args.includes("--paginate")) {
				return { stdout: JSON.stringify([[{ name: "bug" }]]), stderr: "", code: 0 };
			}
			return { stdout: '{"message":"Resource not accessible"}', stderr: "HTTP 403", code: 1 };
		};
		await expect(addPullRequestLabels("org/repo", 42, ["bug"], { runGh: failPost })).rejects.toThrow(
			/Resource not accessible/,
		);
	});
});

describe("rendering and check-run summary with labels", () => {
	const baseResult: RunResult = {
		schema_version: 2,
		tool_version: "1.6.0",
		engine: "pi",
		tools_mode: "read-only",
		profile_fingerprint: "abc",
		discovered_docs: [],
		discovered_skills: [],
		started_at: "2026-12-30T10:00:00Z",
		finished_at: "2026-12-30T10:05:00Z",
		target: {
			kind: "pr",
			repo: "org/repo",
			pr: 42,
			title: "Fix leak",
			base: "111111111111",
			head: "222222222222",
			files: ["openroad/drt/a.cc"],
			additions: 5,
			deletions: 2,
		},
		merge_assessment: {
			verdict: "auto-merge",
			risk: "low",
			rationale: "Small local fix.",
		},
		findings: [],
		hygiene: [],
		labels: ["bug", "Memory"],
		usage: [
			{
				stage: "review",
				model: "google/gemini-4-neon",
				input_tokens: 100,
				output_tokens: 50,
				thinking_tokens: 0,
				cache_read_tokens: 0,
				cost_usd: 0.1,
				tool_calls: 1,
				tools: { submit: 1 },
				seconds: 5,
			},
		],
		totals: { input_tokens: 100, output_tokens: 50, cost_usd: 0.1, seconds: 5 },
	};

	test("renderMarkdown and renderSummary include chosen labels", () => {
		expect(renderMarkdown(baseResult)).toContain("- **Suggested labels:** bug, Memory");
		expect(renderSummary(baseResult, "/tmp/review.md")).toContain("Suggested labels: bug, Memory.");
	});

	test("formatCheckRunSummary reports only applied labels for posted runs and suggested labels for dry runs", () => {
		const postedApplied = formatCheckRunSummary("success", baseResult, {
			url: "https://example/r",
			labels: ["bug"],
		});
		expect(postedApplied).toContain("- **Labels:** `bug`");
		expect(postedApplied).not.toContain("`Memory`");

		// Failed or missing labels on a posted run must never fall back to result.labels.
		const postedEmpty = formatCheckRunSummary("success", baseResult, {
			url: "https://example/r",
			labels: [],
		});
		expect(postedEmpty).not.toContain("Labels");
		const postedOmitted = formatCheckRunSummary("success", baseResult, { url: "https://example/r" });
		expect(postedOmitted).not.toContain("Labels");

		// Dry runs (no posted receipt) display suggested labels explicitly.
		const dryRun = formatCheckRunSummary("success", baseResult);
		expect(dryRun).toContain("- **Suggested labels:** `bug`, `Memory`");
	});

	test("writePostedReceipt persists review receipt before labeling and updates it atomically", () => {
		const dir = mkdtempSync(join(tmpdir(), "or-receipt-"));
		const path = join(dir, "posted.json");
		try {
			const posted = { id: 101, nodeId: "PRR_1", url: "https://example/r/101", inlineCount: 2 };
			writePostedReceipt(path, posted);
			expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
				review_id: 101,
				node_id: "PRR_1",
				url: "https://example/r/101",
				inline_count: 2,
			});

			writePostedReceipt(path, posted, ["bug"]);
			expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
				review_id: 101,
				node_id: "PRR_1",
				url: "https://example/r/101",
				inline_count: 2,
				labels: ["bug"],
			});
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
