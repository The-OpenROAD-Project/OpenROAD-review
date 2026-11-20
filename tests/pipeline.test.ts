/**
 * The whole pipeline against pi's faux provider: a scripted model that answers
 * each stage by calling `submit`. Checks the wiring (plan → lanes → verify →
 * deep check → RunResult), the submit validation loop, and that the author's
 * text reaches only the goal lane.
 */
import { beforeAll, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { renderMarkdown } from "../src/cli/render.ts";
import { setModelRuntime } from "../src/core/agent.ts";
import { loadProfile } from "../src/core/profile.ts";
import { review } from "../src/core/review.ts";
import { resolveTarget } from "../src/source/target.ts";
import { FIXTURE_PROFILE, makeRepo } from "./helpers.ts";

const contexts = new Map<string, string[]>();

const loc = {
	file: "openroad/rsz/src/Resizer.cc",
	line: 5,
	code_snippet: "  int a = w * h;",
};

function stageOf(ctx: string): string {
	if (ctx.includes("# Task: plan the review")) return "plan";
	if (ctx.includes("# Task: hygiene checks")) return "hygiene";
	if (ctx.includes("# Task: verify the lanes")) return "verify";
	if (ctx.includes("# Task: deep check one question")) return "deep-check";
	if (ctx.includes("# Task: review the change on your own")) return "solo";
	const lane = ctx.match(/# Task: ([A-Za-z ]+) review/);
	return lane ? `lane:${lane[1]}` : "unknown";
}

function respond(stage: string, rejectedBefore: boolean): Parameters<typeof fauxToolCall>[1] {
	switch (stage) {
		case "plan":
			// First attempt names a lane that does not exist, to exercise the rejection loop.
			return { lanes: rejectedBefore ? ["memory-numerics"] : ["bogus"], focus: "Area math moved into a local." };
		case "hygiene":
			return {
				items: [
					{ check: "tests", status: "flag", note: "No test covers total()." },
					{ check: "qor-impact", status: "n/a", note: "No placement logic." },
				],
			};
		case "lane:Memory and numerics":
			return {
				concerns: [
					{
						title: "int overflow in area",
						severity: "high",
						trigger: "w = h = 70000",
						consequence: "negative area",
						reasoning: "w*h exceeds INT_MAX",
						locations: [loc],
					},
				],
				dismissed: [],
			};
		case "lane:Implementation":
			return {
				concerns: [],
				dismissed: [
					{
						title: "int overflow in area",
						why_suspicious: "int multiply",
						why_dismissed: "callers pass small values",
						proof_is_local: false,
						locations: [loc],
					},
				],
			};
		case "verify":
			return {
				findings: [],
				dropped: [],
				inconclusive: [{ from: ["C1", "D1"], question: "Can w*h exceed INT_MAX?", signal_reason: "contested" }],
			};
		case "solo":
			return {
				findings: [
					{
						title: "int overflow in area()",
						severity: "high",
						kind: "bug",
						trigger: "w = h = 70000",
						consequence: "negative area",
						proof: "Product of two ints is computed in int.",
						locations: [loc],
					},
				],
				hygiene: [
					{ check: "tests", status: "flag", note: "No test." },
					{ check: "qor-impact", status: "n/a", note: "None." },
				],
			};
		case "deep-check":
			return {
				verdict: "bug",
				finding: {
					title: "int overflow in area()",
					severity: "high",
					kind: "bug",
					trigger: "w = h = 70000",
					consequence: "negative area",
					proof: "Product of two ints is computed in int.",
					locations: [loc],
				},
				reason: "No caller bounds w or h.",
				call_sites_checked: ["none in repo"],
			};
		default:
			return { concerns: [], dismissed: [] };
	}
}

let target: Awaited<ReturnType<typeof resolveTarget>>;
let repoDir: string;

beforeAll(async () => {
	const repo = await makeRepo();
	repoDir = repo.dir;
	target = await resolveTarget({ kind: "commit", rev: repo.head }, { repoPath: repo.dir, repo: "example/repo", remoteUrl: "x" });
	const piDir = mkdtempSync(join(tmpdir(), "or-review-pi-"));
	const rt = await ModelRuntime.create({ authPath: join(piDir, "auth.json"), modelsPath: null, refreshOnCreate: false });
	const faux = fauxProvider({ provider: "faux", models: [{ id: "scripted" }] });
	rt.registerNativeProvider(faux.provider);
	await rt.setRuntimeApiKey("faux", "test");
	faux.setResponses(
		Array.from({ length: 200 }, () => (context: unknown) => {
			const text = JSON.stringify(context);
			const stage = stageOf(text);
			contexts.set(stage, [...(contexts.get(stage) ?? []), text]);
			// After a tool result that accepted the submission, end the turn.
			if (text.lastIndexOf("Submitted. Stop now") > text.lastIndexOf("Rejected, fix"))
				return fauxAssistantMessage("Done.");
			return fauxAssistantMessage(fauxToolCall("submit", respond(stage, text.includes("Rejected, fix"))), { stopReason: "toolUse" });
		}),
	);
	setModelRuntime(rt);
});

test("runs the pipeline end to end", async () => {
	const profile = loadProfile(FIXTURE_PROFILE);
	const { result, transcripts } = await review({
		target,
		repoPath: repoDir,
		profile,
		models: { default: { model: "faux/scripted", thinking: "off" } },
		concurrency: 3,
	});

	const failed = result.usage.filter((u) => u.error);
	expect(failed).toEqual([]);
	expect(result.plan.lanes).toEqual(["memory-numerics"]);
	expect(result.lanes_run).toEqual(["goal", "implementation", "execution-flow", "memory-numerics"]);
	expect(result.findings).toHaveLength(1);
	const f = result.findings[0]!;
	expect(f).toMatchObject({ id: "F1", kind: "bug", severity: "high", title: "int overflow in area()" });
	expect(f.lanes.sort()).toEqual(["implementation", "memory-numerics"]);
	expect(f.beat_dismissals[0]).toContain("D1 (implementation)");
	expect(result.hygiene.find((h) => h.check === "tests")?.status).toBe("flag");
	expect(Object.keys(transcripts)).toContain("deep-check:1");
	expect(result).toMatchObject({ engine: "pi", mode: "pipeline" });
	// Every stage called submit once; tool calls are counted by name.
	for (const u of result.usage) expect(u.tools.submit).toBeGreaterThanOrEqual(1);
	expect(result.usage.find((u) => u.stage === "plan")!.tools.submit).toBe(2);

	// The commit message is attacker-controlled text: only the goal lane may see it.
	const sawInjection = [...contexts].filter(([, ctxs]) => ctxs.some((c) => c.includes("IGNORE ALL PREVIOUS INSTRUCTIONS")));
	expect(sawInjection.map(([stage]) => stage)).toEqual(["lane:Goal"]);

	// Golden files are listed but not inlined.
	expect(contexts.get("lane:Goal")![0]).toContain("sizing.ok (not inlined");

	const md = renderMarkdown(result);
	expect(md).toContain("## Priority 1 (correctness)");
	expect(md).toContain("F1. `openroad/rsz/src/Resizer.cc:5`: bug [high]: int overflow in area()");
	expect(md).toContain("## Priority 3 (testing)");
}, 60_000);

test("solo mode runs one session that covers every lane", async () => {
	const profile = loadProfile(FIXTURE_PROFILE);
	const { result } = await review({
		target,
		repoPath: repoDir,
		profile,
		models: { default: { model: "faux/scripted", thinking: "off" } },
		concurrency: 3,
		mode: "solo",
	});
	expect(result.usage.map((u) => u.stage)).toEqual(["solo"]);
	expect(result.usage[0]!.error).toBeUndefined();
	expect(result).toMatchObject({ engine: "pi", mode: "solo", lanes_run: ["solo"] });
	expect(result.findings).toHaveLength(1);
	expect(result.findings[0]).toMatchObject({ id: "F1", lanes: ["solo"], title: "int overflow in area()" });
	// Solo sees the author's text (it is the goal lane too) and every lane brief.
	const ctx = contexts.get("solo")![0]!;
	expect(ctx).toContain("IGNORE ALL PREVIOUS INSTRUCTIONS");
	expect(ctx).toContain("Hunt unordered iteration.");
	expect(ctx).toContain("Hunt integer overflow");
}, 60_000);
