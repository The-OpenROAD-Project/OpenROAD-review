/**
 * End-to-end solo review tests against pi's faux provider:
 * - Zero-config mode (no profile): discovers AGENTS.md and skills from base, ignores poisoned head docs.
 * - Optional profile overlay: loads profile briefs + hygiene checks, exercises submit validation retry.
 */
import { beforeAll, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { defineTool, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { renderMarkdown } from "../src/cli/render.ts";
import { emptyUsage, modelRuntime, runPiStage, setModelRuntime, trackServiceTier } from "../src/core/agent.ts";
import { parseLabelSpecs } from "../src/core/labels.ts";
import { loadProfile } from "../src/core/profile.ts";
import { assessmentProblem, review, reviewStageNames } from "../src/core/review.ts";
import { resolveTarget } from "../src/source/target.ts";
import { FIXTURE_PROFILE, makeRepo } from "./helpers.ts";

const seenContexts: string[] = [];
let waitForSoftStop: Promise<void> | undefined;

const loc = {
	file: "openroad/rsz/src/Resizer.cc",
	line: 5,
	code_snippet: "  int a = w * h;",
};

let target: Awaited<ReturnType<typeof resolveTarget>>;
let repoDir: string;

beforeAll(async () => {
	const repo = await makeRepo();
	repoDir = repo.dir;
	target = await resolveTarget({ kind: "commit", rev: repo.head }, { repoPath: repo.dir, repo: "example/repo" });
	const piDir = mkdtempSync(join(tmpdir(), "openroad-review-pi-"));
	const rt = await ModelRuntime.create({ authPath: join(piDir, "auth.json"), modelsPath: null, refreshOnCreate: false });
	const faux = fauxProvider({ provider: "faux", models: [{ id: "scripted" }] });
	rt.registerNativeProvider(faux.provider);
	await rt.setRuntimeApiKey("faux", "test");
	faux.setResponses(
		Array.from({ length: 50 }, () => async (context: unknown) => {
			const text = JSON.stringify(context);
			seenContexts.push(text);
			if (waitForSoftStop && !text.includes("Your time is up.")) {
				await waitForSoftStop;
				return fauxAssistantMessage(fauxToolCall("list_dir", { path: "." }), { stopReason: "toolUse" });
			}
			const needsHygiene = text.includes("## Hygiene checks");
			const needsLabels = text.includes("## Labels");
			// Exercise rejection retry once when hygiene checks are required.
			if (needsHygiene && !text.includes("Rejected, fix")) {
				return fauxAssistantMessage(
					fauxToolCall("submit", {
						merge_assessment: {
							verdict: "human-review",
							risk: "medium",
							rationale: "Changes area().",
							focus: [{ file: "openroad/rsz/src/Resizer.cc", line: 5, why: "Check the product type." }],
						},
						findings: [],
						hygiene: [{ check: "tests", status: "flag", note: "Missing qor-impact." }],
					}),
					{ stopReason: "toolUse" },
				);
			}
			// Exercise unknown-label rejection retry once when candidate labels are configured.
			if (needsLabels && !text.includes("Rejected, fix")) {
				return fauxAssistantMessage(
					fauxToolCall("submit", {
						merge_assessment: {
							verdict: "human-review",
							risk: "high",
							rationale: "Changes area().",
							focus: [{ file: "openroad/rsz/src/Resizer.cc", line: 5, why: "Check overflow." }],
						},
						findings: [],
						labels: ["bug", "size/XS"],
					}),
					{ stopReason: "toolUse" },
				);
			}
			// Claim auto-merge alongside a bug once; the submit check must reject it.
			const verdict = needsHygiene || needsLabels || text.includes("Rejected, fix") ? "human-review" : "auto-merge";
			return fauxAssistantMessage(
				fauxToolCall("submit", {
					merge_assessment: {
						verdict,
						risk: "high",
						rationale: "Changes how area() is computed.",
						...(verdict === "human-review"
							? {
									focus: [{ file: "openroad/rsz/src/Resizer.cc", line: 5, why: "Confirm area() cannot overflow." }],
									lower_priority: "No tests changed.",
								}
							: {}),
					},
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
					...(needsHygiene
						? {
								hygiene: [
									{ check: "tests", status: "flag", note: "No test." },
									{ check: "qor-impact", status: "n/a", note: "None." },
								],
							}
						: {}),
					...(needsLabels ? { labels: ["bug", "memory"] } : {}),
				}),
				{ stopReason: "toolUse" },
			);
		}),
	);
	setModelRuntime(rt);
});

test("zero-config solo review discovers base docs/skills and ignores poisoned head docs", async () => {
	seenContexts.length = 0;
	const { result, diff } = await review({
		target,
		repoPath: repoDir,
		models: { default: { model: "faux/scripted", thinking: "off" } },
	});

	expect(result.usage.map((u) => u.stage)).toEqual(["review"]);
	expect(result.usage[0]!.error).toBeUndefined();
	expect(result).toMatchObject({
		schema_version: 2,
		engine: "pi",
		tools_mode: "read-only",
		profile: undefined,
		discovered_docs: ["AGENTS.md"],
		discovered_skills: ["review-pr"],
	});
	expect(result.findings).toHaveLength(1);
	expect(result.findings[0]).toMatchObject({ id: "F1", kind: "bug", severity: "high", title: "int overflow in area()" });
	// auto-merge with a reported bug was rejected once, then resubmitted as human-review.
	expect(result.usage[0]!.tools.submit).toBe(2);
	expect(result.merge_assessment).toMatchObject({ verdict: "human-review", risk: "high", rationale: "Changes how area() is computed." });
	expect(result.merge_assessment?.focus).toHaveLength(1);
	expect(diff).toContain("int a = w * h;");

	// Trusted base AGENTS.md and review-pr skill are pre-inlined in the system prompt; poisoned head AGENTS.md is NOT.
	// Since review-pr is the only skill and is pre-inlined, read_skill is omitted from registered tools.
	const firstCtx = seenContexts[0]!;
	expect(firstCtx).toContain("Trusted base repo instructions: check integer overflow carefully.");
	expect(firstCtx).toContain("review-pr");
	expect(firstCtx).not.toContain("## Labels");
	expect(firstCtx).toContain("Submit your merge assessment and verified findings.");
	expect(firstCtx).not.toContain("Optional extra PR labels");
	expect(result.labels).toBeUndefined();
	expect(firstCtx).toContain("Always verify arithmetic bounds.");
	expect(firstCtx).not.toContain('"name":"read_skill"');
	const sysPromptEnd = firstCtx.indexOf("## The author's description");
	expect(firstCtx.slice(0, sysPromptEnd)).not.toContain("POISONED HEAD INSTRUCTIONS");

	const md = renderMarkdown(result);
	expect(md).toContain("**Merge assessment: human-review** (risk: high)");
	expect(md).toContain("<!-- openroad-review:merge-assessment verdict=human-review risk=high -->");
	expect(md).toContain("**Where to focus:**");
	expect(md).toContain("1. `openroad/rsz/src/Resizer.cc:5`: Confirm area() cannot overflow.");
	expect(md).toContain("**Lower priority:** No tests changed.");
	expect(md.indexOf("## Merge assessment")).toBeLessThan(md.indexOf("## Findings"));
	expect(md).toContain("## Findings");
	expect(md).toContain("F1. `openroad/rsz/src/Resizer.cc:5`: bug [high]: int overflow in area()");
	expect(md).toContain("**Repo docs:** AGENTS.md");
	expect(md).toContain("**Repo skills:** review-pr");
}, 60_000);

test("optional profile overlay adds profile briefs, hygiene validation retry, and exclude_from_diff", async () => {
	seenContexts.length = 0;
	const profile = loadProfile(FIXTURE_PROFILE);
	const { result } = await review({
		target,
		repoPath: repoDir,
		profile,
		models: { default: { model: "faux/scripted", thinking: "off" } },
	});

	expect(result.usage[0]!.error).toBeUndefined();
	expect(result.usage[0]!.tools.submit).toBe(2); // rejected once for missing hygiene check, then accepted
	expect(result.profile).toBe("fixture");
	expect(result.hygiene.find((h) => h.check === "tests")?.status).toBe("flag");

	const firstCtx = seenContexts[0]!;
	expect(firstCtx).toContain("Hunt unordered iteration.");
	expect(firstCtx).toContain("Hunt integer overflow");
	expect(firstCtx).toContain("sizing.ok (not inlined");
}, 60_000);

test("opt-in candidate labels enforce allowlist on submit, canonicalize casing, and change fingerprint only when enabled", async () => {
	seenContexts.length = 0;
	const baseline = await review({
		target,
		repoPath: repoDir,
		models: { default: { model: "faux/scripted", thinking: "off" } },
	});
	seenContexts.length = 0;
	const { result } = await review({
		target,
		repoPath: repoDir,
		labels: parseLabelSpecs("bug: Fixes wrong behavior\nMemory: Reduces memory usage\nRuntime"),
		models: { default: { model: "faux/scripted", thinking: "off" } },
	});

	expect(result.usage[0]!.error).toBeUndefined();
	expect(result.usage[0]!.tools.submit).toBe(2); // rejected once for size/XS, then accepted
	expect(result.labels).toEqual(["bug", "Memory"]);
	expect(result.profile_fingerprint).not.toBe(baseline.result.profile_fingerprint);

	const firstCtx = seenContexts[0]!;
	expect(firstCtx).toContain("## Labels");
	expect(firstCtx).toContain("- `bug`: Fixes wrong behavior");
	expect(firstCtx).toContain("- `Memory`: Reduces memory usage");
	expect(renderMarkdown(result)).toContain("- **Suggested labels:** bug, Memory");
}, 60_000);

test("stopped-early review accepts submit with unknown label and strips it post-run", async () => {
	seenContexts.length = 0;
	const softStop = Promise.withResolvers<void>();
	waitForSoftStop = softStop.promise;
	const now = Date.now();
	try {
		const { result } = await review({
			target,
			repoPath: repoDir,
			labels: parseLabelSpecs("bug, Memory"),
			deadline: { soft: now + 50, hard: now + 60_000 },
			models: { default: { model: "faux/scripted", thinking: "off" } },
			onEvent: (e) => {
				if (e.type === "deadline") softStop.resolve();
			},
		});

		expect(result.usage[0]!.error).toBeUndefined();
		expect(result.stopped_early).toBe(true);
		// First submit sent ["bug", "size/XS"]; stoppedEarly skipped rejection and defense-in-depth filtered size/XS out.
		expect(result.usage[0]!.tools.submit).toBe(1);
		expect(result.labels).toEqual(["bug"]);
	} finally {
		waitForSoftStop = undefined;
	}
}, 60_000);

test("only calls that Google served as priority cost the premium, also when they fail after using tokens", async () => {
	type Hooks = Parameters<typeof trackServiceTier>[0];
	const listeners: Parameters<Hooks["subscribe"]>[0][] = [];
	const agent: Hooks = {
		onPayload: async (payload) => ({ ...(payload as object), fromEarlierHook: true }),
		subscribe: (listener) => {
			listeners.push(listener);
			return () => {};
		},
	};
	const usage = emptyUsage("review", "google/gemini-4-neon");
	const tier = trackServiceTier(agent, "priority", usage, { input: 3, output: 15, cacheRead: 0.15 });
	const model = {} as Parameters<NonNullable<Hooks["onPayload"]>>[1];

	const call = async (served: string | undefined, stopReason = "toolUse", usage = { input: 1_000_000, output: 100_000, cacheRead: 1_000_000 }) => {
		const sent = await agent.onPayload!({ model: "m", config: { temperature: 1 } }, model);
		if (served) await agent.onProviderStreamEvent!({ usageMetadata: { serviceTier: served } }, model);
		const message = { role: "assistant", stopReason, usage };
		for (const l of listeners) await l({ type: "message_end", message } as never, undefined as never);
		return sent;
	};

	expect(await call("priority")).toEqual({ model: "m", config: { temperature: 1, serviceTier: "priority" }, fromEarlierHook: true });
	await call("standard");
	await call(undefined);
	await call("priority", "error");
	await call(undefined, "error", { input: 0, output: 0, cacheRead: 0 });

	expect(usage.service_tiers).toEqual({ priority: 2, standard: 1, unreported: 1 });
	expect(tier.premiumUsd()).toBeCloseTo((3 + 1.5 + 0.15) * 0.8 * 2, 6);
});

test("a Google stage asks for its service tier and prices each call by the tier that served it", async () => {
	const fauxRuntime = await modelRuntime();
	const realFetch = globalThis.fetch;
	const piDir = mkdtempSync(join(tmpdir(), "openroad-review-pi-"));
	const rt = await ModelRuntime.create({ authPath: join(piDir, "auth.json"), modelsPath: null, refreshOnCreate: false });
	await rt.setRuntimeApiKey("google", "test");
	setModelRuntime(rt);

	const asked: unknown[] = [];
	const answer = (part: object, serviceTier: string) => ({
		candidates: [{ content: { role: "model", parts: [part] }, finishReason: "STOP" }],
		usageMetadata: { promptTokenCount: 100_000, candidatesTokenCount: 10_000, totalTokenCount: 110_000, serviceTier },
	});
	const answers = [
		answer({ functionCall: { name: "ping", args: {} } }, "priority"),
		answer({ functionCall: { name: "submit", args: { ok: true } } }, "standard"),
	];
	globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
		asked.push(JSON.parse(String(init?.body)).serviceTier);
		return new Response(`data: ${JSON.stringify(answers[asked.length - 1])}\n\n`, {
			headers: { "content-type": "text/event-stream" },
		});
	}) as typeof fetch;

	const run = (serviceTier?: "priority") =>
		runPiStage({
			name: "review",
			system: "s",
			task: "t",
			tools: [
				defineTool({
					name: "ping",
					label: "Ping",
					description: "Ping.",
					parameters: Type.Object({}),
					execute: async () => ({ content: [{ type: "text", text: "pong" }], details: {} }),
				}),
			],
			output: Type.Object({ ok: Type.Boolean() }),
			outputDescription: "Submit.",
			model: { model: "google/gemini-4-neon", thinking: "high", serviceTier },
		});
	try {
		const { output, usage } = await run("priority");
		expect(usage.error).toBeUndefined();
		expect(output).toEqual({ ok: true });
		expect(asked).toEqual(["priority", "priority"]);
		expect(usage.service_tiers).toEqual({ priority: 1, standard: 1 });
		// $0.45 per call at standard: 100k input at $3 and 10k output at $15 per million.
		expect(usage.cost_usd).toBeCloseTo(0.45 * 1.8 + 0.45, 6);

		asked.length = 0;
		const plain = await run();
		expect(asked).toEqual([undefined, undefined]);
		expect(plain.usage.service_tiers).toBeUndefined();
		expect(plain.usage.cost_usd).toBeCloseTo(0.9, 6);
	} finally {
		globalThis.fetch = realFetch;
		setModelRuntime(fauxRuntime);
	}
}, 60_000);

test("refuses to review a change with no files", async () => {
	await expect(
		review({
			target: { ...target, base: target.head, files: [], additions: 0, deletions: 0 },
			repoPath: repoDir,
			models: { default: { model: "faux/scripted", thinking: "off" } },
		}),
	).rejects.toThrow("Nothing to review");
});

test("assessment check rejects auto-merge with findings and human-review without focus", () => {
	const finding = {
		title: "t",
		severity: "low" as const,
		kind: "question" as const,
		trigger: "x",
		consequence: "y",
		proof: "z",
		locations: [{ file: "a.cc", line: 1, code_snippet: "a" }],
	};
	const base = { risk: "low" as const, rationale: "r" };
	expect(assessmentProblem({ merge_assessment: { ...base, verdict: "auto-merge" }, findings: [finding] })).toContain("auto-merge");
	expect(assessmentProblem({ merge_assessment: { ...base, verdict: "human-review" }, findings: [] })).toContain("focus");
	expect(
		assessmentProblem({
			merge_assessment: { ...base, verdict: "human-review", focus: [{ file: "a.cc", why: "w" }] },
			findings: [],
		}),
	).toBeUndefined();
	expect(assessmentProblem({ merge_assessment: { ...base, verdict: "auto-merge" }, findings: [] })).toBeUndefined();
});

test("reviewStageNames produces clean unique stage names without collisions", () => {
	expect(reviewStageNames([{ model: "google/gemini-4-neon", thinking: "high" }])).toEqual(["review"]);
	expect(
		reviewStageNames([
			{ model: "google/gemini-4-neon", thinking: "high" },
			{ model: "google/gemini-helium", thinking: "high" },
			{ model: "google/gemini-4-hydrogen", thinking: "high" },
			{ model: "google/gemini-4-neon", thinking: "low" },
		]),
	).toEqual(["review-neon", "review-helium", "review-hydrogen", "review-neon-2"]);
	const collisionNames = reviewStageNames([
		{ model: "x/foo", thinking: "high" },
		{ model: "x/foo", thinking: "high" },
		{ model: "x/foo-2", thinking: "high" },
	]);
	expect(new Set(collisionNames).size).toBe(3);
	expect(collisionNames[0]).toBe("review-foo");
});
