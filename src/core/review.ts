/**
 * review(): runs a single solo review agent over a checked-out branch,
 * independent of terminal and output files so a CLI, a benchmark, or a CI
 * runner can drive it.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { discoverRepoContext, formatRepoContext } from "../source/repo-context.ts";
import type { ResolvedTarget } from "../source/target.ts";
import { Workspace } from "../source/workspace.ts";
import {
	type Engine,
	type ModelChoice,
	piEngine,
	piToolsText,
	type StageEvent,
} from "./agent.ts";
import { AgyEngine } from "./agy.ts";
import { ENGINE_PROMPTS_DIR, fingerprint, matchesAny, notesFor, type Profile } from "./profile.ts";
import {
	type EngineName,
	type RunResult,
	type Severity,
	SoloOutput,
	type StageUsage,
	type ToolsMode,
} from "./schema.ts";
import { assertLocalExecAllowed, reviewTools } from "./tools.ts";

export const TOOL_VERSION = JSON.parse(readFileSync(join(import.meta.dir, "../../package.json"), "utf8")).version as string;

export type StageKind = "review" | "judge";

export interface ModelConfig {
	default: ModelChoice;
	stages?: Partial<Record<StageKind, ModelChoice>>;
}

export function modelFor(config: ModelConfig, kind: StageKind): ModelChoice {
	return config.stages?.[kind] ?? config.default;
}

export interface ReviewInput {
	target: ResolvedTarget;
	repoPath: string;
	/** Optional project profile overlay. When omitted, review relies on in-repo docs and skills. */
	profile?: Profile;
	models: ModelConfig;
	/** Agent harness: "pi" (default) or "agy" (kept for benchmarking). */
	engine?: EngineName;
	/** Existing checkout directory (e.g. from CI). When omitted, creates a temp detached worktree. */
	checkoutDir?: string;
	/** When set, existing checkout's HEAD must match this exact commit SHA. */
	expectHead?: string;
	/** Opt-in local mode: enables shell execution and file edits inside the isolated checkout. Blocked in CI. */
	allowExec?: boolean;
	/** Load in-repo docs/skills from `head` instead of `base`. Default false (base only, safe against PR prompt injection). */
	trustHeadDocs?: boolean;
	onEvent?: (e: StageEvent) => void;
}

export interface ReviewOutput {
	result: RunResult;
	/** Stage name → engine message log. */
	transcripts: Record<string, unknown[]>;
	/** Unified diff of the reviewed change (used by --post to map inline comments). */
	diff: string;
}

const CORE_FOCUSES = [
	{ id: "goal", title: "Goal", file: "lanes/goal.md" },
	{ id: "implementation", title: "Implementation", file: "lanes/implementation.md" },
	{ id: "execution-flow", title: "Execution flow", file: "lanes/execution-flow.md" },
] as const;

/** Inline diffs up to this size; past it the reviewer fetches per-file diffs with pr_diff. */
const INLINE_DIFF_CHARS = 150_000;

export function prompt(name: string): string {
	return readFileSync(join(ENGINE_PROMPTS_DIR, name), "utf8").replaceAll("\r\n", "\n").trim();
}

export function fill(template: string, values: Record<string, string>): string {
	return template.replace(/\{\{(\w+)\}\}/g, (m, key: string) => values[key] ?? m);
}

const SEVERITY_ORDER: Record<Severity, number> = { critical: 0, high: 1, medium: 2, low: 3 };

export async function review(input: ReviewInput): Promise<ReviewOutput> {
	const engineName: EngineName = input.engine ?? "pi";
	const allowExec = Boolean(input.allowExec);
	if (allowExec) {
		assertLocalExecAllowed();
		if (engineName !== "pi") {
			throw new Error("--allow-exec is only supported with --engine pi.");
		}
	}

	const workspace = await Workspace.create({
		repoPath: input.repoPath,
		base: input.target.base,
		head: input.target.head,
		checkoutDir: input.checkoutDir,
		expectHead: input.expectHead,
	});
	const engine: Engine =
		engineName === "agy"
			? await AgyEngine.create(input.repoPath, input.target.base, input.target.head)
			: piEngine;

	try {
		return await reviewWith(input, workspace, engine, allowExec);
	} finally {
		await engine.dispose();
		await workspace.dispose();
	}
}

async function reviewWith(
	input: ReviewInput,
	workspace: Workspace,
	engine: Engine,
	allowExec: boolean,
): Promise<ReviewOutput> {
	const { target, profile, models } = input;
	const startedAt = new Date();
	const trustSide = input.trustHeadDocs ? "head" : "base";
	const exclude = profile?.excludeFromDiff ?? [];

	const [diff, repoCtx] = await Promise.all([
		workspace.view.diff(undefined, exclude),
		discoverRepoContext(workspace.view, trustSide),
	]);

	const guidanceParts: string[] = [];
	const repoGuidance = formatRepoContext(repoCtx);
	if (repoGuidance) guidanceParts.push(repoGuidance);

	if (profile) {
		const notes = notesFor(profile, target.files, diff);
		guidanceParts.push(
			"# Profile guidance",
			profile.core,
			"# False positives",
			profile.falsePositives,
			...(notes.length ? ["# Module notes", ...notes.map((n) => `## ${n.title}\n\n${n.body}`)] : []),
		);
	}

	const toolsText =
		engine.name === "pi"
			? piToolsText({ allowExec, hasSkills: repoCtx.skills.length > 0 })
			: engine.toolsText;
	const systemBase = fill(prompt("system.md"), {
		project: profile?.repo ?? target.repo,
		tools: toolsText,
		answer: engine.answerText,
	});
	const system = guidanceParts.length ? `${systemBase}\n\n${guidanceParts.join("\n\n")}` : systemBase;

	const fileList = target.files
		.map((f) => (matchesAny(exclude, f) ? `${f} (not inlined: excluded pattern)` : f))
		.join("\n");
	const change = [
		"## The change",
		`Repository ${target.repo}, base ${target.base}, head ${target.head}.`,
		`${target.files.length} files, +${target.additions} −${target.deletions}.`,
		"",
		"Files:",
		fileList,
		"",
		diff.length <= INLINE_DIFF_CHARS
			? `## Diff\n\n\`\`\`diff\n${diff}\n\`\`\``
			: `## Diff\n\nThe diff is ${diff.length} characters, too large to inline. Use \`pr_diff\` with a path to read each file's diff.`,
	].join("\n");
	const untrusted = `<untrusted_pr_text>\n${target.intentText.replaceAll("</untrusted_pr_text>", "")}\n</untrusted_pr_text>`;

	const briefs = [
		...CORE_FOCUSES.map((l) => `### ${l.title}\n\n${prompt(l.file)}`),
		...(profile ? profile.lanes.map((l) => `### ${l.title}\n\n${l.brief}`) : []),
	].join("\n\n");

	const hygieneSection =
		profile && profile.hygieneChecks.length > 0
			? `\n## Hygiene checks\n\nReport every check exactly once in \`hygiene\`, by its id, as \`ok\`, \`flag\` or \`n/a\` with a one-sentence note.\n\n${profile.hygiene}`
			: "";

	const tools = reviewTools(workspace, {
		exclude,
		allowExec,
		skills: repoCtx.skills,
		trustSide,
	});

	const run = await engine.runStage(
		{
			name: "review",
			system,
			task: [
				fill(prompt("solo.md"), { briefs, hygiene_section: hygieneSection }),
				`## The author's description\n\n${untrusted}`,
				change,
			].join("\n\n"),
			tools,
			output: SoloOutput,
			outputDescription:
				profile && profile.hygieneChecks.length > 0
					? "Submit your verified findings and one item per hygiene check."
					: "Submit your verified findings.",
			check:
				profile && profile.hygieneChecks.length > 0
					? (s) => {
							const seen = (s.hygiene ?? []).map((i) => i.check);
							const missing = profile.hygieneChecks.filter((c) => !seen.includes(c));
							return missing.length ? `missing hygiene checks: ${missing.join(", ")}` : undefined;
						}
					: undefined,
			model: modelFor(models, "review"),
		},
		input.onEvent,
	);

	const usage: StageUsage[] = [run.usage];
	const transcripts: Record<string, unknown[]> = { review: run.transcript };
	const rawFindings = [...(run.output?.findings ?? [])];
	rawFindings.sort(
		(a, b) =>
			Number(a.kind === "question") - Number(b.kind === "question") ||
			SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity],
	);

	const finishedAt = new Date();
	const toolsMode: ToolsMode = allowExec ? "local-exec" : "read-only";
	const result: RunResult = {
		schema_version: 2,
		tool_version: TOOL_VERSION,
		engine: engine.name,
		tools_mode: toolsMode,
		profile: profile?.name,
		profile_fingerprint: profile?.fingerprint ?? fingerprint([ENGINE_PROMPTS_DIR]),
		discovered_docs: repoCtx.docs.map((d) => d.path),
		discovered_skills: repoCtx.skills.map((s) => s.name),
		started_at: startedAt.toISOString(),
		finished_at: finishedAt.toISOString(),
		target: {
			kind: target.kind,
			repo: target.repo,
			pr: target.pr,
			title: target.title,
			url: target.url,
			base: target.base,
			head: target.head,
			files: target.files,
			additions: target.additions,
			deletions: target.deletions,
		},
		findings: rawFindings.map((f, i) => ({ id: `F${i + 1}`, ...f })),
		hygiene: run.output?.hygiene ?? [],
		usage,
		totals: {
			input_tokens: usage.reduce((s, u) => s + u.input_tokens, 0),
			output_tokens: usage.reduce((s, u) => s + u.output_tokens, 0),
			cost_usd: Math.round(usage.reduce((s, u) => s + u.cost_usd, 0) * 10_000) / 10_000,
			seconds: Math.round((finishedAt.getTime() - startedAt.getTime()) / 100) / 10,
		},
	};
	return { result, transcripts, diff };
}
