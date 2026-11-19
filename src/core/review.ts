/**
 * review(): the whole pipeline for one change, independent of terminal and
 * output files so a CLI, a benchmark or a future queue worker can drive it.
 *
 *   plan → lanes ∥ hygiene → verify → deep checks → RunResult
 *
 * The shape follows Sashiko (github.com/sashiko-dev/sashiko, Apache-2.0):
 * lanes report concerns and dismissals with proof, a verifier triages both,
 * and every contested item gets its own deep check.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { TSchema } from "typebox";
import { RepoView } from "../source/repo-view.ts";
import type { ResolvedTarget } from "../source/target.ts";
import { type Engine, type ModelChoice, piEngine, pool, type StageEvent, type StageRun, type StageSpec } from "./agent.ts";
import { AgyEngine } from "./agy.ts";
import { ENGINE_PROMPTS_DIR, type Profile, matchesAny, matchesProfileGlobs, notesFor } from "./profile.ts";
import {
	type Concern,
	DeepCheckOutput,
	type Dismissal,
	type Finding,
	type HygieneItem,
	HygieneOutput,
	LaneOutput,
	PlanOutput,
	type RunResult,
	type Severity,
	SoloOutput,
	type StageUsage,
	VerifyOutput,
} from "./schema.ts";
import { repoTools } from "./tools.ts";

export const TOOL_VERSION = JSON.parse(readFileSync(join(import.meta.dir, "../../package.json"), "utf8")).version as string;

export type StageKind = "plan" | "lane" | "hygiene" | "verify" | "deep-check" | "judge";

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
	profile: Profile;
	models: ModelConfig;
	concurrency: number;
	/** The agent harness that runs every stage. Default pi. */
	engine?: "pi" | "agy";
	/** The full pipeline, or one reviewer doing the whole review in a single session. Default pipeline. */
	mode?: "pipeline" | "solo";
	onEvent?: (e: StageEvent) => void;
}

export interface ReviewOutput {
	result: RunResult;
	/** Stage name → pi message log. */
	transcripts: Record<string, unknown[]>;
}

const CORE_LANES = [
	{ id: "goal", title: "Goal", file: "lanes/goal.md" },
	{ id: "implementation", title: "Implementation", file: "lanes/implementation.md" },
	{ id: "execution-flow", title: "Execution flow", file: "lanes/execution-flow.md" },
] as const;

/** Inline diffs up to this size; past it the lanes fetch per-file diffs with pr_diff. */
const INLINE_DIFF_CHARS = 150_000;

export function prompt(name: string): string {
	return readFileSync(join(ENGINE_PROMPTS_DIR, name), "utf8").replaceAll("\r\n", "\n").trim();
}

export function fill(template: string, values: Record<string, string>): string {
	return template.replace(/\{\{(\w+)\}\}/g, (m, key: string) => values[key] ?? m);
}

const SEVERITY_ORDER: Record<Severity, number> = { critical: 0, high: 1, medium: 2, low: 3 };

interface Numbered<T> {
	id: string;
	lane: string;
	item: T;
}

export async function review(input: ReviewInput): Promise<ReviewOutput> {
	const engine: Engine =
		input.engine === "agy" ? await AgyEngine.create(input.repoPath, input.target.base, input.target.head) : piEngine;
	try {
		return await reviewWith(input, engine, input.mode ?? "pipeline");
	} finally {
		await engine.dispose();
	}
}

async function reviewWith(input: ReviewInput, engine: Engine, mode: "pipeline" | "solo"): Promise<ReviewOutput> {
	const { target, profile, models } = input;
	const startedAt = new Date();
	const view = new RepoView(input.repoPath, target.base, target.head);
	const usage: StageUsage[] = [];
	const transcripts: Record<string, unknown[]> = {};
	const run = async <S extends TSchema>(spec: StageSpec<S>): Promise<StageRun<S>> => {
		const r = await engine.runStage(spec, input.onEvent);
		usage.push(r.usage);
		transcripts[spec.name] = r.transcript;
		return r;
	};

	// Shared context.
	const diff = await view.diff(undefined, profile.excludeFromDiff);
	const notes = notesFor(profile, target.files, diff);
	const guidance = [
		"# Project guidance",
		profile.core,
		"# False positives",
		profile.falsePositives,
		...(notes.length ? ["# Module notes", ...notes.map((n) => `## ${n.title}\n\n${n.body}`)] : []),
	].join("\n\n");
	const system = `${fill(prompt("system.md"), { project: profile.repo, tools: engine.toolsText, answer: engine.answerText })}\n\n${guidance}`;
	const fileList = target.files
		.map((f) => (matchesAny(profile.excludeFromDiff, f) ? `${f} (not inlined: test data or golden output)` : f))
		.join("\n");
	const change = [
		"## The change",
		`Repository ${target.repo}, base ${target.base}, head ${target.head}.`,
		`${target.files.length} files, +${target.additions} −${target.deletions}.`,
		"",
		"Files:",
		fileList,
		"",
		// agy reads its task from a file and has no pr_diff tool, so it always gets the whole diff.
		diff.length <= INLINE_DIFF_CHARS || engine.name !== "pi"
			? `## Diff\n\n\`\`\`diff\n${diff}\n\`\`\``
			: `## Diff\n\nThe diff is ${diff.length} characters, too large to inline. Use \`pr_diff\` with a path to read each file's diff.`,
	].join("\n");
	const untrusted = `<untrusted_pr_text>\n${target.intentText.replaceAll("</untrusted_pr_text>", "")}\n</untrusted_pr_text>`;
	const tools = (showPrMessages: boolean) => repoTools(view, { showPrMessages, exclude: profile.excludeFromDiff });

	const finish = (parts: {
		plan: RunResult["plan"];
		lanesRun: string[];
		findings: Omit<Finding, "id">[];
		hygiene: HygieneItem[];
		dropped: RunResult["dropped"];
	}): ReviewOutput => {
		parts.findings.sort(
			(a, b) =>
				Number(a.kind === "question") - Number(b.kind === "question") ||
				SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity],
		);
		const finishedAt = new Date();
		const result: RunResult = {
			schema_version: 1,
			tool_version: TOOL_VERSION,
			engine: engine.name,
			mode,
			profile: profile.name,
			profile_fingerprint: profile.fingerprint,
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
			plan: parts.plan,
			lanes_run: parts.lanesRun,
			findings: parts.findings.map((f, i) => ({ id: `F${i + 1}`, ...f })),
			hygiene: parts.hygiene,
			dropped: parts.dropped,
			usage,
			totals: {
				input_tokens: usage.reduce((s, u) => s + u.input_tokens, 0),
				output_tokens: usage.reduce((s, u) => s + u.output_tokens, 0),
				cost_usd: Math.round(usage.reduce((s, u) => s + u.cost_usd, 0) * 10_000) / 10_000,
				seconds: Math.round((finishedAt.getTime() - startedAt.getTime()) / 100) / 10,
			},
		};
		return { result, transcripts };
	};

	// Solo: one reviewer, every lane's brief, one session. The baseline the pipeline has to beat.
	if (mode === "solo") {
		const briefs = [
			...CORE_LANES.map((l) => `### ${l.title}\n\n${prompt(l.file)}`),
			...profile.lanes.map((l) => `### ${l.title}\n\n${l.brief}`),
		].join("\n\n");
		const r = await run({
			name: "solo",
			system,
			task: [
				fill(prompt("solo.md"), { briefs, checks: profile.hygiene }),
				`## The author's description\n\n${untrusted}`,
				change,
			].join("\n\n"),
			tools: tools(true),
			output: SoloOutput,
			outputDescription: "Submit your verified findings and one item per hygiene check.",
			check: (s) => {
				const seen = s.hygiene.map((i) => i.check);
				const missing = profile.hygieneChecks.filter((c) => !seen.includes(c));
				return missing.length ? `missing hygiene checks: ${missing.join(", ")}` : undefined;
			},
			model: modelFor(models, "lane"),
		});
		return finish({
			plan: { lanes: profile.lanes.map((l) => l.id), focus: "(solo review: one session covered every lane)" },
			lanesRun: ["solo"],
			findings: (r.output?.findings ?? []).map((f) => ({ ...f, lanes: ["solo"], beat_dismissals: [] })),
			hygiene: r.output?.hygiene ?? [],
			dropped: [],
		});
	}

	// 1. Plan.
	const laneIds = profile.lanes.map((l) => l.id);
	const laneCatalog = profile.lanes
		.map((l) => {
			const hit = target.files.filter((f) => matchesProfileGlobs(profile, l.hint_paths, f));
			return `- \`${l.id}\` (${l.title}): ${l.summary}${hit.length ? ` Hint paths match: ${hit.slice(0, 5).join(", ")}.` : ""}`;
		})
		.join("\n");
	const planRun = await run({
		name: "plan",
		system,
		task: `${fill(prompt("plan.md"), { lanes: laneCatalog })}\n\n${change}`,
		tools: tools(false),
		output: PlanOutput,
		outputDescription: "Submit the specialist lanes to run and the review focus.",
		check: (p) => {
			const bad = p.lanes.filter((l) => !laneIds.includes(l));
			return bad.length ? `unknown lane ids: ${bad.join(", ")}; choose from ${laneIds.join(", ")}` : undefined;
		},
		model: modelFor(models, "plan"),
	});
	const plan = planRun.output ?? { lanes: laneIds, focus: "(planner failed; running every lane)" };
	const focus = `## Focus from triage\n\n${plan.focus}`;

	// 2. Lanes and hygiene, in parallel.
	const lanes = [
		...CORE_LANES.map((l) => ({ id: l.id, title: l.title, brief: prompt(l.file) })),
		...profile.lanes.filter((l) => plan.lanes.includes(l.id)).map((l) => ({ id: l.id, title: l.title, brief: l.brief })),
	];
	type LaneJob = { kind: "lane"; lane: (typeof lanes)[number] } | { kind: "hygiene" };
	const jobs: LaneJob[] = [...lanes.map((lane) => ({ kind: "lane" as const, lane })), { kind: "hygiene" }];
	const laneResults = new Map<string, LaneOutput>();
	let hygiene: HygieneItem[] = [];
	await pool(jobs, input.concurrency, async (job) => {
		if (job.kind === "hygiene") {
			const r = await run({
				name: "hygiene",
				system,
				task: `${fill(prompt("hygiene.md"), { checks: profile.hygiene })}\n\n${change}`,
				tools: tools(false),
				output: HygieneOutput,
				outputDescription: "Submit one item per hygiene check.",
				check: (h) => {
					const seen = h.items.map((i) => i.check);
					const missing = profile.hygieneChecks.filter((c) => !seen.includes(c));
					const unknown = seen.filter((c) => !profile.hygieneChecks.includes(c));
					if (missing.length) return `missing checks: ${missing.join(", ")}`;
					if (unknown.length) return `unknown checks: ${unknown.join(", ")}`;
					return undefined;
				},
				model: modelFor(models, "hygiene"),
			});
			hygiene = r.output?.items ?? [];
			return;
		}
		const isGoal = job.lane.id === "goal";
		const r = await run({
			name: `lane:${job.lane.id}`,
			system,
			task: [
				fill(prompt("lane.md"), { lane_title: job.lane.title, lane_brief: job.lane.brief }),
				focus,
				...(isGoal ? [`## The author's description\n\n${untrusted}`] : []),
				change,
			].join("\n\n"),
			tools: tools(isGoal),
			output: LaneOutput,
			outputDescription: "Submit your concerns and dismissed candidates.",
			model: modelFor(models, "lane"),
		});
		if (r.output) laneResults.set(job.lane.id, r.output);
	});

	// Number every concern and dismissal across lanes.
	const concerns: Numbered<Concern>[] = [];
	const dismissals: Numbered<Dismissal>[] = [];
	for (const lane of lanes) {
		const out = laneResults.get(lane.id);
		if (!out) continue;
		for (const c of out.concerns) concerns.push({ id: `C${concerns.length + 1}`, lane: lane.id, item: c });
		for (const d of out.dismissed) dismissals.push({ id: `D${dismissals.length + 1}`, lane: lane.id, item: d });
	}
	const byId = new Map<string, Numbered<Concern> | Numbered<Dismissal>>([
		...concerns.map((c) => [c.id, c] as const),
		...dismissals.map((d) => [d.id, d] as const),
	]);
	const lanesOf = (ids: string[]) => [...new Set(ids.map((id) => byId.get(id)?.lane).filter((l): l is string => !!l))];
	const describeDismissal = (id: string) => {
		const d = byId.get(id) as Numbered<Dismissal> | undefined;
		return d ? `${id} (${d.lane}) "${d.item.title}": ${d.item.why_dismissed}` : id;
	};

	const findings: Omit<Finding, "id">[] = [];
	const dropped: RunResult["dropped"] = [];

	// 3. Verify. Nothing to verify when no lane raised or dismissed anything.
	if (byId.size > 0) {
		const items = JSON.stringify(
			{
				concerns: concerns.map((c) => ({ id: c.id, lane: c.lane, ...c.item })),
				dismissed: dismissals.map((d) => ({ id: d.id, lane: d.lane, ...d.item })),
			},
			null,
			1,
		);
		const verifyRun = await run({
			name: "verify",
			system,
			task: `${prompt("verify.md")}\n\n## Items\n\n\`\`\`json\n${items}\n\`\`\`\n\n${focus}\n\n${change}`,
			tools: tools(false),
			output: VerifyOutput,
			outputDescription: "Submit the triage of every concern and dismissal id.",
			check: (v) => {
				const seen = [...v.findings, ...v.dropped, ...v.inconclusive].flatMap((x) => x.from);
				const missing = [...byId.keys()].filter((id) => !seen.includes(id));
				const unknown = seen.filter((id) => !byId.has(id));
				if (unknown.length) return `unknown ids: ${unknown.join(", ")}`;
				if (missing.length) return `ids not triaged: ${missing.join(", ")}`;
				return undefined;
			},
			model: modelFor(models, "verify"),
		});
		const verdict = verifyRun.output;
		if (!verdict) {
			// Verifier failed: hand every concern to the reviewer as an unverified question.
			for (const c of concerns)
				findings.push({
					...c.item,
					kind: "question",
					proof: `UNVERIFIED (the verify stage failed): ${c.item.reasoning}`,
					lanes: [c.lane],
					beat_dismissals: [],
				});
		} else {
			for (const f of verdict.findings)
				findings.push({
					...f.finding,
					lanes: lanesOf(f.from),
					beat_dismissals: f.overruled_dismissals.map(describeDismissal),
				});
			for (const d of verdict.dropped) {
				const first = byId.get(d.from[0]!);
				dropped.push({ from: d.from, title: first?.item.title ?? d.from.join(","), reason: d.reason });
			}

			// 4. Deep checks, one per inconclusive item.
			await pool(verdict.inconclusive, input.concurrency, async (q, i) => {
				const related = q.from.map((id) => {
					const x = byId.get(id);
					return x ? { id, lane: x.lane, kind: id.startsWith("C") ? "concern" : "dismissal", ...x.item } : { id };
				});
				const r = await run({
					name: `deep-check:${i + 1}`,
					system,
					task: `${fill(prompt("deep-check.md"), {
						question: q.question,
						items: `\`\`\`json\n${JSON.stringify(related, null, 1)}\n\`\`\``,
					})}\n\n${change}`,
					tools: tools(false),
					output: DeepCheckOutput,
					outputDescription: "Submit your verdict on the question.",
					check: (d) => (d.verdict !== "not_a_bug" && !d.finding ? "a bug or question verdict needs `finding`" : undefined),
					model: modelFor(models, "deep-check"),
				});
				const out = r.output;
				const firstItem = byId.get(q.from[0]!)?.item;
				if (out && out.verdict === "not_a_bug") {
					dropped.push({ from: q.from, title: firstItem?.title ?? q.question, reason: out.reason });
				} else if (out?.finding) {
					findings.push({
						...out.finding,
						kind: out.verdict === "bug" ? out.finding.kind : "question",
						proof: `${out.finding.proof}\n\nCall sites checked: ${out.call_sites_checked.join("; ") || "none listed"}`,
						lanes: lanesOf(q.from),
						beat_dismissals:
							out.verdict === "bug" ? q.from.filter((id) => id.startsWith("D")).map(describeDismissal) : [],
					});
				} else if (firstItem) {
					// The deep check failed; keep the question for the reviewer rather than lose it.
					findings.push({
						title: firstItem.title,
						severity: "severity" in firstItem ? firstItem.severity : "low",
						kind: "question",
						trigger: "trigger" in firstItem ? firstItem.trigger : firstItem.why_suspicious,
						consequence: "consequence" in firstItem ? firstItem.consequence : "unknown",
						proof: `UNRESOLVED (deep check failed): ${q.question}`,
						locations: firstItem.locations,
						lanes: lanesOf(q.from),
						beat_dismissals: [],
					});
				}
			});
		}
	}

	return finish({ plan, lanesRun: lanes.map((l) => l.id), findings, hygiene, dropped });
}
