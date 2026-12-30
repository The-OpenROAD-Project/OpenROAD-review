/**
 * review(): runs a single solo review agent over a checked-out branch,
 * independent of terminal and output files so a CLI, a benchmark, or a CI
 * runner can drive it.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { discoverRepoContext, formatRepoContext, partitionRepoSkills } from "../source/repo-context.ts";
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
import type { Deadline } from "./deadline.ts";
import { formatLabelsPromptSection, type LabelSpec, normalizeSelectedLabels } from "./labels.ts";
import { ENGINE_PROMPTS_DIR, fingerprint, matchesAny, notesFor, type Profile } from "./profile.ts";
import {
	type EngineName,
	type RunResult,
	type Severity,
	SoloOutput,
	SoloOutputBase,
	type StageUsage,
	type ToolsMode,
} from "./schema.ts";
import { assertLocalExecAllowed, reviewTools } from "./tools.ts";
import { buildTurn0Context } from "./turn0.ts";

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
	/** Optional candidate PR labels the reviewer may select from. Empty disables labeling. */
	labels?: LabelSpec[];
	/** When the reviewer must submit what it has verified, and when the caller kills the process. pi only. */
	deadline?: Deadline;
	onEvent?: (e: StageEvent) => void;
}

export interface ReviewOutput {
	result: RunResult;
	/** Stage name → engine message log. */
	transcripts: Record<string, unknown[]>;
	/** Unified diff of the reviewed change (used by --post to map inline comments). */
	diff: string;
	/** The deadline passed before the reviewer submitted anything. */
	timedOut: boolean;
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

/** A change with an open bug or question, or one that was not fully reviewed, is not one to merge unreviewed. */
export function assessmentProblem(s: SoloOutput, stoppedEarly = false): string | undefined {
	const a = s.merge_assessment;
	if (a.verdict === "auto-merge" && stoppedEarly) {
		return "merge_assessment.verdict is auto-merge but you stopped before the review was complete; use human-review and name in focus the places you did not check";
	}
	if (a.verdict === "auto-merge" && s.findings.length > 0) {
		return "merge_assessment.verdict is auto-merge but you reported findings; a change with an open bug or question needs human-review";
	}
	if (a.verdict === "human-review" && !a.focus?.length) {
		return "merge_assessment.verdict is human-review but focus is empty; name the places a maintainer should look at, most important first";
	}
	return undefined;
}

const SEVERITY_ORDER: Record<Severity, number> = { critical: 0, high: 1, medium: 2, low: 3 };

export async function review(input: ReviewInput): Promise<ReviewOutput> {
	if (input.target.files.length === 0 || input.target.base === input.target.head) {
		throw new Error(
			`Nothing to review: ${input.target.base.slice(0, 12)}..${input.target.head.slice(0, 12)} changes no files.`,
		);
	}
	const engineName: EngineName = input.engine ?? "pi";
	const allowExec = Boolean(input.allowExec);
	if (allowExec) {
		assertLocalExecAllowed();
		if (engineName !== "pi") {
			throw new Error("--allow-exec is only supported with --engine pi.");
		}
	}
	if (input.deadline && engineName !== "pi") {
		throw new Error("A deadline is only supported with --engine pi.");
	}

	const workspace = await Workspace.create({
		repoPath: input.repoPath,
		base: input.target.base,
		head: input.target.head,
		checkoutDir: input.checkoutDir,
		expectHead: input.expectHead,
		deepen: input.target.deepen,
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
	const turn0 = await buildTurn0Context(workspace.view, {
		files: target.files,
		exclude,
		diff,
		inlineDiffLimit: INLINE_DIFF_CHARS,
	});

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

	const { onDemand: onDemandSkills } = partitionRepoSkills(repoCtx.skills, trustSide);
	const toolsText =
		engine.name === "pi"
			? piToolsText({ allowExec, hasSkills: onDemandSkills.length > 0 })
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
		turn0.promptDiff.length <= INLINE_DIFF_CHARS
			? `## Diff\n\n\`\`\`diff\n${turn0.promptDiff}\n\`\`\``
			: `## Diff\n\nThe diff is ${diff.length} characters, too large to inline. Use \`pr_diff\` with a path to read each file's diff.`,
		...(turn0.callersSection ? ["", turn0.callersSection] : []),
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
	const labelSpecs = input.labels ?? [];
	const labelsSection = formatLabelsPromptSection(labelSpecs);
	const hasHygiene = Boolean(profile && profile.hygieneChecks.length > 0);
	const hasLabels = labelSpecs.length > 0;
	const outputParts = ["your merge assessment", "verified findings"];
	if (hasHygiene) outputParts.push("one item per hygiene check");
	if (hasLabels) outputParts.push("any applicable labels from the candidate list");
	const outputDescription =
		outputParts.length === 2
			? `Submit ${outputParts[0]} and ${outputParts[1]}.`
			: `Submit ${outputParts.slice(0, -1).join(", ")}, and ${outputParts.at(-1)}.`;

	let resetReadCache: (() => void) | undefined;
	const tools = reviewTools(workspace, {
		exclude,
		allowExec,
		skills: onDemandSkills,
		trustSide,
		registerReadCacheReset: (fn) => {
			resetReadCache = fn;
		},
	});

	const run = await engine.runStage(
		{
			name: "review",
			system,
			task: [
				fill(prompt("solo.md"), { briefs, hygiene_section: hygieneSection }),
				...(labelsSection ? [labelsSection] : []),
				`## The author's description\n\n${untrusted}`,
				change,
			].join("\n\n"),
			tools,
			output: hasLabels ? SoloOutput : SoloOutputBase,
			outputDescription,
			check: (s: SoloOutput, stoppedEarly) => {
				const problems: string[] = [];
				const problem = assessmentProblem(s, stoppedEarly);
				if (problem) problems.push(problem);
				if (hasHygiene && profile) {
					const seen = (s.hygiene ?? []).map((i) => i.check);
					const missing = profile.hygieneChecks.filter((c) => !seen.includes(c));
					if (missing.length) problems.push(`missing hygiene checks: ${missing.join(", ")}`);
				}
				if (hasLabels && !stoppedEarly) {
					const { invalid } = normalizeSelectedLabels(s.labels, labelSpecs);
					if (invalid.length > 0) {
						problems.push(
							`unknown label(s): ${invalid.join(", ")}; choose only from: ${labelSpecs.map((l) => l.name).join(", ")}`,
						);
					}
				}
				return problems.length ? problems.join("; ") : undefined;
			},
			model: modelFor(models, "review"),
			deadline: input.deadline,
		},
		(e) => {
			if (e.type === "model" && e.event.type === "compaction" && !e.event.error) resetReadCache?.();
			input.onEvent?.(e);
		},
	);

	const usage: StageUsage[] = [run.usage];
	const transcripts: Record<string, unknown[]> = { review: run.transcript };
	const rawFindings = [...(run.output?.findings ?? [])];
	rawFindings.sort(
		(a, b) =>
			Number(a.kind === "question") - Number(b.kind === "question") ||
			SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity],
	);

	const selectedLabels = hasLabels
		? normalizeSelectedLabels((run.output as SoloOutput | undefined)?.labels, labelSpecs).valid
		: undefined;

	const baseFingerprint = profile?.fingerprint ?? fingerprint([ENGINE_PROMPTS_DIR]);
	const profileFingerprint = hasLabels
		? createHash("sha256").update(baseFingerprint).update("\0").update(labelsSection).digest("hex").slice(0, 12)
		: baseFingerprint;

	const finishedAt = new Date();
	const toolsMode: ToolsMode = allowExec ? "local-exec" : "read-only";
	const result: RunResult = {
		schema_version: 2,
		tool_version: TOOL_VERSION,
		engine: engine.name,
		tools_mode: toolsMode,
		profile: profile?.name,
		profile_fingerprint: profileFingerprint,
		discovered_docs: repoCtx.docs.map((d) => d.path),
		discovered_skills: repoCtx.skills.map((s) => s.name),
		started_at: startedAt.toISOString(),
		finished_at: finishedAt.toISOString(),
		stopped_early: run.stoppedEarly || undefined,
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
		merge_assessment: run.output?.merge_assessment,
		findings: rawFindings.map((f, i) => ({ id: `F${i + 1}`, ...f })),
		hygiene: run.output?.hygiene ?? [],
		...(selectedLabels !== undefined ? { labels: selectedLabels } : {}),
		usage,
		totals: {
			input_tokens: usage.reduce((s, u) => s + u.input_tokens, 0),
			output_tokens: usage.reduce((s, u) => s + u.output_tokens, 0),
			cost_usd: Math.round(usage.reduce((s, u) => s + u.cost_usd, 0) * 10_000) / 10_000,
			seconds: Math.round((finishedAt.getTime() - startedAt.getTime()) / 100) / 10,
		},
	};
	return { result, transcripts, diff, timedOut: run.timedOut };
}
