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
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { renderMarkdown } from "../src/cli/render.ts";
import { emptyUsage, setModelRuntime, trackServiceTier } from "../src/core/agent.ts";
import { loadProfile } from "../src/core/profile.ts";
import { review } from "../src/core/review.ts";
import { resolveTarget } from "../src/source/target.ts";
import { FIXTURE_PROFILE, makeRepo } from "./helpers.ts";

const seenContexts: string[] = [];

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
		Array.from({ length: 50 }, () => (context: unknown) => {
			const text = JSON.stringify(context);
			seenContexts.push(text);
			if (text.lastIndexOf("Submitted. Stop now") > text.lastIndexOf("Rejected, fix")) {
				return fauxAssistantMessage("Done.");
			}
			const needsHygiene = text.includes("## Hygiene checks");
			// Exercise rejection retry once when hygiene checks are required.
			if (needsHygiene && !text.includes("Rejected, fix")) {
				return fauxAssistantMessage(
					fauxToolCall("submit", {
						findings: [],
						hygiene: [{ check: "tests", status: "flag", note: "Missing qor-impact." }],
					}),
					{ stopReason: "toolUse" },
				);
			}
			return fauxAssistantMessage(
				fauxToolCall("submit", {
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
	expect(diff).toContain("int a = w * h;");

	// Trusted base AGENTS.md is in the system prompt; poisoned head AGENTS.md is NOT in system prompt (only in diff).
	const firstCtx = seenContexts[0]!;
	expect(firstCtx).toContain("Trusted base repo instructions: check integer overflow carefully.");
	expect(firstCtx).toContain("review-pr");
	const sysPromptEnd = firstCtx.indexOf("## The author's description");
	expect(firstCtx.slice(0, sysPromptEnd)).not.toContain("POISONED HEAD INSTRUCTIONS");

	const md = renderMarkdown(result);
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

test("a service tier is sent on every call, and only calls served as priority cost the premium", async () => {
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

	const call = async (served: string | undefined, stopReason = "toolUse") => {
		const sent = await agent.onPayload!({ model: "m", config: { temperature: 1 } }, model);
		if (served) await agent.onProviderStreamEvent!({ usageMetadata: { serviceTier: served } }, model);
		const message = { role: "assistant", stopReason, usage: { input: 1_000_000, output: 100_000, cacheRead: 1_000_000 } };
		for (const l of listeners) await l({ type: "message_end", message } as never, undefined as never);
		return sent;
	};

	expect(await call("priority")).toEqual({ model: "m", config: { temperature: 1, serviceTier: "priority" }, fromEarlierHook: true });
	await call("standard");
	await call(undefined);
	await call("priority", "error");

	expect(usage.service_tiers).toEqual({ priority: 1, standard: 1, unreported: 1 });
	expect(tier.premiumUsd()).toBeCloseTo((3 + 1.5 + 0.15) * 0.8, 6);
});
