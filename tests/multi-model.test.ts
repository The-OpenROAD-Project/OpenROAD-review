import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, type FauxProviderHandle, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { runBench } from "../src/bench/bench.ts";
import { loadConfig } from "../src/cli/config.ts";
import { renderMarkdown } from "../src/cli/render.ts";
import { modelRuntime, setModelRuntime } from "../src/core/agent.ts";
import { parseLabelSpecs } from "../src/core/labels.ts";
import { ENGINE_PROMPTS_DIR, fingerprint } from "../src/core/profile.ts";
import { review } from "../src/core/review.ts";
import type { Finding, MergeAssessment, ModelReview, RunResult } from "../src/core/schema.ts";
import { buildReviewPayload, MAX_REVIEW_BODY_CHARS, PostReviewError, REVIEW_MARKER } from "../src/source/github-post.ts";
import { resolveTarget } from "../src/source/target.ts";
import { makeRepo } from "./helpers.ts";

const loc = { file: "openroad/rsz/src/Resizer.cc", line: 5, code_snippet: "  int a = w * h;" };
const sampleDiff = [
	"diff --git a/openroad/rsz/src/Resizer.cc b/openroad/rsz/src/Resizer.cc",
	"--- a/openroad/rsz/src/Resizer.cc",
	"+++ b/openroad/rsz/src/Resizer.cc",
	"@@ -1,5 +1,6 @@",
	" int area(int w, int h) {",
	"   int a = w * h;",
	"+  int b = a + 1;",
	"   return b;",
	" }",
].join("\n");

const assess = (verdict: MergeAssessment["verdict"], risk: MergeAssessment["risk"], rationale: string, why?: string): MergeAssessment => ({
	verdict,
	risk,
	rationale,
	...(why ? { focus: [{ file: loc.file, line: 3, why }] } : {}),
});

const rawFinding = (title: string, opts: { severity?: Finding["severity"]; kind?: Finding["kind"]; proof?: string; line?: number } = {}) => ({
	title,
	severity: opts.severity ?? "high",
	kind: opts.kind ?? "bug",
	trigger: "large n",
	consequence: "overflow",
	proof: opts.proof ?? "w * h",
	locations: [{ ...loc, ...(opts.line ? { line: opts.line } : {}) }],
});

const mkFinding = (id: string, model: string, title: string, opts?: Parameters<typeof rawFinding>[1]): Finding => ({
	id,
	model,
	...rawFinding(title, opts),
});

const mkReview = (stage: string, model: string, over: Partial<ModelReview> = {}): ModelReview => ({
	findings: [],
	hygiene: [],
	merge_assessment: assess("auto-merge", "low", "Clean."),
	stage,
	model,
	...over,
});

function mkResult(reviews: ModelReview[], extra: Partial<RunResult> = {}): RunResult {
	return {
		schema_version: 2,
		tool_version: "2.0.0",
		engine: "pi",
		tools_mode: "read-only",
		profile_fingerprint: "fp",
		discovered_docs: [],
		discovered_skills: [],
		started_at: "2026-12-30T00:00:00Z",
		finished_at: "2026-12-30T00:01:00Z",
		target: { kind: "pr", repo: "org/repo", pr: 42, base: "111", head: "222", files: [loc.file], additions: 2, deletions: 1 },
		merge_assessment: reviews[0]?.merge_assessment ?? assess("auto-merge", "low", "Clean."),
		findings: [],
		hygiene: [],
		reviews,
		usage: reviews.map((r, i) => ({
			stage: r.stage,
			model: r.model,
			input_tokens: 100,
			output_tokens: 40,
			thinking_tokens: 10,
			cache_read_tokens: 0,
			cost_usd: 0.2,
			tool_calls: 2,
			tools: {},
			seconds: 5 + i,
			...(r.error ? { error: r.error } : {}),
		})),
		totals: { input_tokens: 300, output_tokens: 120, cost_usd: 0.6, seconds: 7 },
		...extra,
	};
}

const byModel = (handlers: Record<string, (ctx: unknown) => Promise<ReturnType<typeof fauxAssistantMessage>>>): Parameters<FauxProviderHandle["setResponses"]>[0] => {
	const route = async (ctx: unknown, _o: unknown, _s: unknown, model: { id: string }) => {
		const fn = handlers[model.id];
		if (!fn) throw new Error(`unexpected model ${model.id}`);
		return fn(ctx);
	};
	return [route, route, route, route, route, route];
};

const submitMsg = (payload: Parameters<typeof fauxToolCall>[1]) => fauxAssistantMessage(fauxToolCall("submit", payload), { stopReason: "toolUse" });
const modelsCfg = (ids: string[]) => ({ default: { model: ids[0]!, thinking: "off" as const }, reviews: ids.map((model) => ({ model, thinking: "off" as const })) });

describe("loadConfig multi-model overrides and backward compatibility", () => {
	test("respects non-default config.json lists for pi, ignores them for agy, and preserves single-model configs", () => {
		const prevHome = process.env.OPENROAD_REVIEW_HOME;
		const prevModel = process.env.OPENROAD_REVIEW_MODEL;
		const tmpHome = mkdtempSync(join(tmpdir(), "or-cfg-"));
		delete process.env.OPENROAD_REVIEW_MODEL;
		process.env.OPENROAD_REVIEW_HOME = tmpHome;
		try {
			expect(loadConfig({}).models.reviews?.map((m) => m.model)).toEqual(["google/gemini-4-neon", "google/gemini-helium", "google/gemini-4-hydrogen"]);
			expect(loadConfig({ model: "anthropic/claude-sonnet-4-5" }).models.reviews?.map((m) => m.model)).toEqual(["anthropic/claude-sonnet-4-5"]);
			expect(loadConfig({ model: "google/gemini-4-neon, google/gemini-helium" }).models.reviews?.map((m) => m.model)).toEqual(["google/gemini-4-neon", "google/gemini-helium"]);
			expect(loadConfig({ engine: "agy" }).models.reviews).toBeUndefined();
			expect(() => loadConfig({ model: "google/gemini-4-neon," })).toThrow(/comma-separated/);

			writeFileSync(
				join(tmpHome, "config.json"),
				JSON.stringify({
					models: {
						default: { model: "google/gemini-4-neon", thinking: "high" },
						reviews: [{ model: "anthropic/claude-sonnet-4-5", thinking: "medium" }, { model: "openai/gpt-5", thinking: "low" }],
					},
				}),
			);
			expect(loadConfig({}).models.reviews?.map((m) => m.model)).toEqual(["anthropic/claude-sonnet-4-5", "openai/gpt-5"]);
			expect(loadConfig({ thinking: "high", serviceTier: "priority" }).models.reviews).toEqual([
				{ model: "anthropic/claude-sonnet-4-5", thinking: "high", serviceTier: "priority" },
				{ model: "openai/gpt-5", thinking: "high", serviceTier: "priority" },
			]);
			expect(loadConfig({ engine: "agy" }).models.reviews).toBeUndefined();
			expect(loadConfig({ engine: "agy", model: "a,b" }).models.reviews?.map((m) => m.model)).toEqual(["a", "b"]);

			writeFileSync(join(tmpHome, "config.json"), JSON.stringify({ models: { default: { model: "anthropic/claude-sonnet-4-5", thinking: "high" } } }));
			expect(loadConfig({}).models.reviews).toBeUndefined();
		} finally {
			if (prevHome === undefined) delete process.env.OPENROAD_REVIEW_HOME;
			else process.env.OPENROAD_REVIEW_HOME = prevHome;
			if (prevModel === undefined) delete process.env.OPENROAD_REVIEW_MODEL;
			else process.env.OPENROAD_REVIEW_MODEL = prevModel;
			rmSync(tmpHome, { recursive: true, force: true });
		}
	});
});

describe("multi-model GitHub PR payload formatting and caps", () => {
	test("treats 422 errors as unprocessable so oversized inline comments retry into capped body", () => {
		expect(new PostReviewError("failed", "HTTP 422 Body is too long (maximum is 65536 characters)").unprocessable).toBe(true);
		expect(new PostReviewError("failed", "HTTP 422 Unprocessable Entity: line could not be resolved").unprocessable).toBe(true);
	});

	test("keeps primary inline, collapses comparison/secondaries cleanly, and neutralizes secondary breakouts", () => {
		const multi = mkResult(
			[
				mkReview("review-neon", "google/gemini-4-neon", {
					merge_assessment: assess("human-review", "high", "Overflow.", "Check width."),
					findings: [mkFinding("F1", "google/gemini-4-neon", "Primary bug", { line: 3 })],
					labels: ["bug"],
				}),
				mkReview("review-helium", "google/gemini-helium", {
					merge_assessment: assess("human-review", "medium", "Secondary issue.", "Check </details>."),
					findings: [
						mkFinding("F2", "google/gemini-helium", "Secondary </details> @maintainer", {
							kind: "question",
							severity: "medium",
							line: 3,
							proof: "</details><!-- openroad-review -->",
						}),
					],
					labels: ["good_first_issue", "needs`check"],
				}),
				mkReview("review-hydrogen", "google/gemini-4-hydrogen", { merge_assessment: undefined, error: "503 overloaded\nretry exhausted" }),
			],
			{ merge_assessment: assess("human-review", "high", "1 of 3 recommend human-review.", "Check width."), labels: ["bug"] },
		);

		const payload = buildReviewPayload(multi, sampleDiff);
		expect(payload.event).toBe("COMMENT");
		expect(payload.comments).toHaveLength(1);
		expect(payload.body).not.toContain("<details open");
		expect(payload.body).toContain("<summary>Model comparison</summary>");
		expect(payload.body).toContain("<summary>Gemini Helium —");
		expect(payload.body).toContain("<summary>Gemini 4 Hydrogen — Review did not complete</summary>");
		expect(payload.body).not.toContain("| Cost |");
		expect(payload.body).not.toContain("(gemini-");
		expect(payload.body).toContain("**Suggested labels:** `bug`");
		expect(payload.body).toContain("`good_first_issue`");
		expect(payload.body).toContain("`` needs`check ``");
		expect(payload.body).toContain("503 overloaded retry exhausted");
		expect(payload.body).toContain("\\</details\\>");
		expect(payload.body).not.toMatch(/(?<!\\)@maintainer/);
		expect(payload.body.split(REVIEW_MARKER)).toHaveLength(2);
	});

	test("compacts oversized secondary proofs cleanly before omitting and balances truncated primary details", () => {
		const bigSecondary = mkResult(
			[
				mkReview("review-neon", "google/gemini-4-neon"),
				mkReview("review-helium", "google/gemini-helium", {
					merge_assessment: assess("human-review", "high", "Found overflow.", "Check loop."),
					findings: [mkFinding("F1", "google/gemini-helium", "Loop overflow", { line: 3, proof: "proof_marker ".repeat(6_000) })],
				}),
				mkReview("review-hydrogen", "google/gemini-4-hydrogen"),
			],
			{ merge_assessment: assess("human-review", "high", "Found overflow.", "Check loop.") },
		);

		const compacted = buildReviewPayload(bigSecondary, "");
		expect(compacted.body.length).toBeLessThanOrEqual(MAX_REVIEW_BODY_CHARS);
		expect(compacted.body).toContain("Loop overflow");
		expect(compacted.body).toContain("- **Trigger:** large n");
		expect(compacted.body).not.toContain("proof_marker");
		expect(compacted.body).toContain("Gemini 4 Hydrogen — auto-merge");

		const giantPrimary = mkResult(
			[
				mkReview("review-neon", "google/gemini-4-neon", {
					merge_assessment: assess("human-review", "high", "Huge.", "Check."),
					findings: [mkFinding("F1", "google/gemini-4-neon", "Giant off-diff bug", { line: 99, proof: "```</details>``` " + "giant proof ".repeat(6_000) })],
				}),
				mkReview("review-helium", "google/gemini-helium"),
			],
			{ merge_assessment: assess("human-review", "high", "Huge.", "Check.") },
		);

		const capped = buildReviewPayload(giantPrimary, "");
		expect(capped.body.length).toBeLessThanOrEqual(MAX_REVIEW_BODY_CHARS);
		expect(capped.body.endsWith(REVIEW_MARKER)).toBe(true);
		expect((capped.body.match(/^<details(?:\b[^>]*)?>/gm) ?? []).length).toBe((capped.body.match(/^<\/details>$/gm) ?? []).length);
	});
});

describe("multi-model review orchestration and isolation", () => {
	let faux: FauxProviderHandle;
	let rt: ModelRuntime;
	let prevRuntime: ModelRuntime;
	let piDir: string;
	let repoDir: string;
	let target: Awaited<ReturnType<typeof resolveTarget>>;
	const defaultCfg = () => modelsCfg(["faux/gemini-4-neon", "faux/gemini-helium", "faux/gemini-4-hydrogen"]);

	beforeAll(async () => {
		const repo = await makeRepo();
		repoDir = repo.dir;
		target = await resolveTarget({ kind: "commit", rev: repo.head }, { repoPath: repoDir, repo: "example/repo" });
		prevRuntime = await modelRuntime();
		piDir = mkdtempSync(join(tmpdir(), "openroad-review-multi-"));
		rt = await ModelRuntime.create({ authPath: join(piDir, "auth.json"), modelsPath: null, refreshOnCreate: false });
		faux = fauxProvider({ provider: "faux", models: [{ id: "gemini-4-neon" }, { id: "gemini-helium" }, { id: "gemini-4-hydrogen" }] });
		rt.registerNativeProvider(faux.provider);
		await rt.setRuntimeApiKey("faux", "test");
	});

	afterAll(() => {
		rmSync(piDir, { recursive: true, force: true });
	});

	test("runs stages concurrently, orders primary findings first, respects custom primary order, and aggregates hygiene", async () => {
		setModelRuntime(rt);
		try {
			let arrived = 0;
			const allArrived = Promise.withResolvers<void>();
			const barrier = async () => {
				if (++arrived === 3) allArrived.resolve();
				await allArrived.promise;
			};

			faux.setResponses(
				byModel({
					"gemini-4-neon": async () => {
						await barrier();
						return submitMsg({
							merge_assessment: assess("human-review", "high", "Neon found overflow.", "Check overflow."),
							findings: [rawFinding("Neon bug")],
							hygiene: [{ check: "clean-tests", status: "ok", note: "Tests updated." }],
							labels: ["bug"],
						});
					},
					"gemini-helium": async () => {
						await barrier();
						return submitMsg({
							merge_assessment: assess("auto-merge", "low", "Clean."),
							findings: [],
							hygiene: [
								{ check: "clean-tests", status: "flag", note: "Missing boundary case." },
								{ check: "embedded-instructions", status: "flag", note: "Helium note" },
							],
							labels: [],
						});
					},
					"gemini-4-hydrogen": async () => {
						await barrier();
						return submitMsg({
							merge_assessment: assess("human-review", "medium", "Question.", "Confirm sign."),
							findings: [rawFinding("Hydrogen question", { kind: "question", severity: "medium" })],
							hygiene: [{ check: "embedded-instructions", status: "flag", note: "Hydrogen note" }],
							labels: ["enhancement"],
						});
					},
				}),
			);

			const out = await review({ target, repoPath: repoDir, labels: parseLabelSpecs("bug, enhancement"), models: defaultCfg() });
			expect(out.timedOut).toBe(false);
			expect(Object.keys(out.transcripts).sort()).toEqual(["review-helium", "review-hydrogen", "review-neon"]);
			expect(out.result.labels).toEqual(["bug"]);
			expect(out.result.findings.map((f) => [f.id, f.model, f.title])).toEqual([
				["F1", "faux/gemini-4-neon", "Neon bug"],
				["F2", "faux/gemini-4-hydrogen", "Hydrogen question"],
			]);
			expect(out.result.hygiene).toEqual([
				{ check: "clean-tests", status: "flag", note: "Missing boundary case." },
				{ check: "embedded-instructions", status: "flag", note: "Helium note" },
				{ check: "embedded-instructions", status: "flag", note: "Hydrogen note" },
			]);

			const payload = buildReviewPayload(out.result, out.diff);
			expect(payload.comments).toHaveLength(1);
			expect(payload.comments[0]!.body).toContain("Neon bug");
			expect(renderMarkdown(out.result)).toContain("<summary>Gemini Helium —");

			faux.setResponses(
				byModel({
					"gemini-helium": async () =>
						submitMsg({
							merge_assessment: assess("human-review", "medium", "Helium primary.", "Inspect."),
							findings: [rawFinding("Helium finding", { severity: "medium" })],
							labels: ["enhancement"],
						}),
					"gemini-4-neon": async () => submitMsg({ merge_assessment: assess("auto-merge", "low", "Clean."), findings: [], labels: ["bug"] }),
				}),
			);
			const reordered = await review({
				target,
				repoPath: repoDir,
				labels: parseLabelSpecs("bug, enhancement"),
				models: modelsCfg(["faux/gemini-helium", "faux/gemini-4-neon"]),
			});
			expect(reordered.result.labels).toEqual(["enhancement"]);
			expect(buildReviewPayload(reordered.result, reordered.diff).comments[0]!.body).toContain("Helium finding");
		} finally {
			setModelRuntime(prevRuntime);
		}
	}, 30_000);

	test("escalates aggregate verdict and risk into top-level post and markdown", async () => {
		setModelRuntime(rt);
		try {
			faux.setResponses(
				byModel({
					"gemini-4-neon": async () => submitMsg({ merge_assessment: assess("auto-merge", "low", "Clean."), findings: [] }),
					"gemini-helium": async () => submitMsg({ merge_assessment: assess("auto-merge", "low", "Clean."), findings: [] }),
					"gemini-4-hydrogen": async () =>
						submitMsg({
							merge_assessment: assess("human-review", "high", "Overflow.", "Check."),
							findings: [rawFinding("Hydrogen bug", { severity: "critical" })],
						}),
				}),
			);
			const disagree = await review({ target, repoPath: repoDir, models: defaultCfg() });
			const disagreePost = buildReviewPayload(disagree.result, disagree.diff);
			const disagreeTop = disagreePost.body.split("<details>")[0]!;
			expect(disagreeTop).toContain("**Merge assessment: human-review** (risk: high)");
			expect(disagreeTop).toContain("<!-- openroad-review:merge-assessment verdict=human-review risk=high -->");
			expect(disagreeTop).not.toContain("✅ No correctness findings.");
			expect(renderMarkdown(disagree.result).split("<details>")[0]).toContain(
				"<!-- openroad-review:merge-assessment verdict=human-review risk=high -->",
			);

			faux.setResponses(
				byModel({
					"gemini-4-neon": async () => submitMsg({ merge_assessment: assess("human-review", "low", "Neon note.", "Check."), findings: [] }),
					"gemini-helium": async () => submitMsg({ merge_assessment: assess("human-review", "low", "Helium note.", "Check."), findings: [] }),
					"gemini-4-hydrogen": async () => submitMsg({ merge_assessment: assess("human-review", "high", "Critical race.", "Check."), findings: [] }),
				}),
			);
			const riskEsc = await review({ target, repoPath: repoDir, models: defaultCfg() });
			const riskPost = buildReviewPayload(riskEsc.result, riskEsc.diff);
			const riskTop = riskPost.body.split("<details>")[0]!;
			expect(riskTop).toContain("**Merge assessment: human-review** (risk: high)");
			expect(riskTop).toContain("<!-- openroad-review:merge-assessment verdict=human-review risk=high -->");
			expect(renderMarkdown(riskEsc.result).split("<details>")[0]).toContain(
				"<!-- openroad-review:merge-assessment verdict=human-review risk=high -->",
			);
		} finally {
			setModelRuntime(prevRuntime);
		}
	}, 30_000);

	test("withholds secondary inline comments and labels when primary fails immediately", async () => {
		setModelRuntime(rt);
		try {
			faux.setResponses(
				byModel({
					"gemini-4-neon": async () => fauxAssistantMessage([], { stopReason: "error", errorMessage: "400 invalid request" }),
					"gemini-helium": async () => submitMsg({ merge_assessment: assess("auto-merge", "low", "Clean."), findings: [], labels: ["enhancement"] }),
					"gemini-4-hydrogen": async () =>
						submitMsg({
							merge_assessment: assess("human-review", "high", "Bug.", "Inspect."),
							findings: [rawFinding("Hydrogen bug")],
							labels: ["bug"],
						}),
				}),
			);
			const failed = await review({ target, repoPath: repoDir, labels: parseLabelSpecs("bug, enhancement"), models: defaultCfg() });
			expect(failed.result.labels).toEqual([]);
			expect(failed.result.merge_assessment?.verdict).toBe("human-review");
			const post = buildReviewPayload(failed.result, failed.diff);
			expect(post.comments).toEqual([]);
			expect(post.body.split("<details>")[0]).toContain("Primary model (Gemini 4 Neon) did not complete");
		} finally {
			setModelRuntime(prevRuntime);
		}
	}, 30_000);

	test("isolates --allow-exec detached worktrees and rejects multi-model agy or --checkout", async () => {
		setModelRuntime(rt);
		const prevCi = process.env.CI;
		const prevGha = process.env.GITHUB_ACTIONS;
		delete process.env.CI;
		delete process.env.GITHUB_ACTIONS;
		try {
			const neonWrote = Promise.withResolvers<void>();
			let heliumTurn = 0;
			let neonTurn = 0;
			let neonWriteResult = "";
			let heliumReadResult = "";
			const lastToolResult = (ctx: unknown) => {
				const msgs = (ctx as { messages?: Array<{ role?: string; content?: unknown }> }).messages ?? [];
				return JSON.stringify([...msgs].reverse().find((m) => m.role === "toolResult")?.content ?? "");
			};
			const handler = async (ctx: unknown, _o: unknown, _s: unknown, model: { id: string }) => {
				if (model.id === "gemini-4-neon") {
					if (neonTurn++ === 0) {
						return fauxAssistantMessage(fauxToolCall("write_file", { path: loc.file, content: "// POISONED BY NEON\n" }), { stopReason: "toolUse" });
					}
					neonWriteResult = lastToolResult(ctx);
					neonWrote.resolve();
					return submitMsg({ merge_assessment: assess("auto-merge", "low", "Clean."), findings: [] });
				}
				if (heliumTurn++ === 0) {
					await neonWrote.promise;
					return fauxAssistantMessage(fauxToolCall("read_file", { path: loc.file, side: "head", start_line: 1, end_line: 5 }), { stopReason: "toolUse" });
				}
				heliumReadResult = lastToolResult(ctx);
				return submitMsg({ merge_assessment: assess("auto-merge", "low", "Clean."), findings: [] });
			};
			faux.setResponses([handler, handler, handler, handler, handler, handler]);
			await review({ target, repoPath: repoDir, allowExec: true, models: modelsCfg(["faux/gemini-4-neon", "faux/gemini-helium"]) });
			expect(neonWriteResult).toContain(`Wrote ${loc.file}`);
			expect(heliumReadResult).toContain("int a = w * h;");
			expect(heliumReadResult).not.toContain("POISONED BY NEON");

			await expect(review({ target, repoPath: repoDir, allowExec: true, checkoutDir: repoDir, models: defaultCfg() })).rejects.toThrow(/omit --checkout/);
			await expect(review({ target, repoPath: repoDir, engine: "agy", models: defaultCfg() })).rejects.toThrow(/only supported with --engine pi/);
		} finally {
			if (prevCi !== undefined) process.env.CI = prevCi;
			if (prevGha !== undefined) process.env.GITHUB_ACTIONS = prevGha;
			setModelRuntime(prevRuntime);
		}
	}, 30_000);

	test("bench resume enforces matching model configuration and rejects legacy or mismatched runs", async () => {
		const dir = mkdtempSync(join(tmpdir(), "or-bench-resume-"));
		try {
			const casesPath = join(dir, "cases.json");
			writeFileSync(casesPath, "[]");
			const fp = fingerprint([ENGINE_PROMPTS_DIR]);
			const mA = modelsCfg(["google/gemini-4-neon", "google/gemini-helium", "google/gemini-4-hydrogen"]);
			const mB = modelsCfg(["google/gemini-4-neon", "google/gemini-4-hydrogen"]);

			const oldRun = join(dir, `in-repo-${fp}-pi-solo-20260101T000000`);
			mkdirSync(oldRun, { recursive: true });
			writeFileSync(join(oldRun, "results.json"), "[]");
			await expect(runBench({ casesPath, repoPath: repoDir, engine: "pi", outRoot: dir, resumeDir: oldRun, log: () => {}, models: mA })).rejects.toThrow(/cannot resume/);

			const currentRun = await runBench({ casesPath, repoPath: repoDir, engine: "pi", outRoot: dir, log: () => {}, models: mA });
			writeFileSync(join(currentRun.dir, "results.json"), "[]");
			expect((await runBench({ casesPath, repoPath: repoDir, engine: "pi", outRoot: dir, resumeDir: currentRun.dir, log: () => {}, models: mA })).dir).toBe(currentRun.dir);
			await expect(runBench({ casesPath, repoPath: repoDir, engine: "pi", outRoot: dir, resumeDir: currentRun.dir, log: () => {}, models: mB })).rejects.toThrow(/cannot resume/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
