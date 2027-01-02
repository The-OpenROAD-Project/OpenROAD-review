/**
 * `openroad-review bench`: review every benchmark case's introducing commit, ask a
 * judge whether any finding is the known bug, and report recall overall, per
 * lane and per confidence, with the tokens, tool calls, time and cost each
 * review took. Findings also go to labels.csv, where a person marks each one
 * real or not to measure precision. (docs/benchmark-format.md)
 *
 * The judge runs on pi with the judge model, so runs across engines (`pi`,
 * `agy`) or models are scored the same way.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import { runStage } from "../core/agent.ts";
import { ENGINE_PROMPTS_DIR, fingerprint, type Profile } from "../core/profile.ts";
import { fill, type ModelConfig, modelFor, prompt, review, reviewModelsFor } from "../core/review.ts";
import type { EngineName, Finding, RunResult } from "../core/schema.ts";
import { detectRepoFromGit } from "../source/repo-context.ts";
import { resolveTarget } from "../source/target.ts";

export const BenchCase = Type.Object({
	id: Type.String(),
	Commit: Type.String({ pattern: "^[0-9a-f]{40}$" }),
	"Fixed-by": Type.String({ pattern: "^[0-9a-f]{40}$" }),
	subsystem: Type.String(),
	lane: Type.String(),
	problem_description: Type.String(),
	buggy_locations: Type.Array(Type.Object({ file: Type.String(), line: Type.Integer() })),
	confidence: Type.Union([Type.Literal("high"), Type.Literal("medium")]),
	notes: Type.Optional(Type.String()),
	range: Type.Optional(Type.String()),
});
export type BenchCase = Static<typeof BenchCase>;

const Judgement = Type.Object({
	hit: Type.Boolean(),
	finding_id: Type.Optional(Type.String({ description: "The id of the matching finding, when hit." })),
	reasoning: Type.String(),
});

/** What a review consumed, summed over its stages (the judge excluded). */
export interface CaseUsage {
	input_tokens: number;
	output_tokens: number;
	thinking_tokens: number;
	cache_read_tokens: number;
	tool_calls: number;
	tools: Record<string, number>;
	cost_usd: number;
	/** Wall-clock time of the review. */
	seconds: number;
	stages: number;
	failed_stages: number;
}

export interface CaseResult {
	id: string;
	lane: string;
	confidence: string;
	/** The harness that reviewed ("pi" or "agy"). */
	engine: EngineName;
	/** Kept for bench-compare compatibility with older pipeline/solo runs. */
	mode: string;
	hit: boolean;
	finding_id?: string;
	reasoning: string;
	findings: number;
	usage: CaseUsage;
	judge_cost_usd: number;
	run?: RunResult;
	error?: string;
}

export function loadCases(path: string): BenchCase[] {
	const raw = JSON.parse(readFileSync(path, "utf8"));
	if (!Array.isArray(raw)) throw new Error(`${path}: expected an array of cases`);
	raw.forEach((c, i) => {
		if (!Value.Check(BenchCase, c)) {
			const e = [...Value.Errors(BenchCase, c)].slice(0, 3).map((x) => `${x.instancePath} ${x.message}`);
			throw new Error(`${path}: case ${i} (${c?.id}) invalid: ${e.join("; ")}`);
		}
	});
	return raw as BenchCase[];
}

export function caseUsage(run: RunResult | undefined): CaseUsage {
	const u: CaseUsage = {
		input_tokens: 0,
		output_tokens: 0,
		thinking_tokens: 0,
		cache_read_tokens: 0,
		tool_calls: 0,
		tools: {},
		cost_usd: 0,
		seconds: run?.totals.seconds ?? 0,
		stages: 0,
		failed_stages: 0,
	};
	for (const s of run?.usage ?? []) {
		u.input_tokens += s.input_tokens;
		u.output_tokens += s.output_tokens;
		u.thinking_tokens += s.thinking_tokens ?? 0;
		u.cache_read_tokens += s.cache_read_tokens;
		u.tool_calls += s.tool_calls;
		u.cost_usd += s.cost_usd;
		u.stages++;
		if (s.error) u.failed_stages++;
		for (const [t, c] of Object.entries(s.tools ?? {})) u.tools[t] = (u.tools[t] ?? 0) + c;
	}
	return u;
}

function findingsForJudge(findings: Finding[]): string {
	if (findings.length === 0) return "(no findings)";
	return findings
		.map(
			(f) =>
				`### ${f.id} [${f.kind}, ${f.severity}] ${f.title}\nTrigger: ${f.trigger}\nConsequence: ${f.consequence}\nLocations: ${f.locations.map((l) => `${l.file}:${l.line}`).join(", ")}\nProof: ${f.proof.slice(0, 1500)}`,
		)
		.join("\n\n");
}

export async function runCase(
	c: BenchCase,
	ctx: {
		repoPath: string;
		profile?: Profile;
		models: ModelConfig;
		engine: EngineName;
		log: (s: string) => void;
	},
): Promise<CaseResult> {
	const base = { id: c.id, lane: c.lane, confidence: c.confidence, engine: ctx.engine, mode: "solo" };
	try {
		const spec = c.range
			? { kind: "range" as const, base: c.range.split("..")[0]!, head: c.range.split("..").at(-1)! }
			: { kind: "commit" as const, rev: c.Commit };
		const detected = ctx.profile
			? { repo: ctx.profile.repo, remoteUrl: ctx.profile.remoteUrl }
			: await detectRepoFromGit(ctx.repoPath);
		const target = await resolveTarget(spec, {
			repoPath: ctx.repoPath,
			repo: detected.repo,
			remoteUrl: detected.remoteUrl,
		});
		const { result } = await review({
			target,
			repoPath: ctx.repoPath,
			profile: ctx.profile,
			models: ctx.models,
			engine: ctx.engine,
			onEvent: (e) => e.type === "end" && ctx.log(`  ${c.id} ${e.stage}${e.usage.error ? ` FAILED: ${e.usage.error}` : ""}`),
		});
		const bug = `${c.problem_description}\n\nWhere: ${c.buggy_locations.map((l) => `${l.file}:${l.line}`).join(", ")}`;
		const judge = await runStage({
			name: "judge",
			system: "You judge whether a code review found a known bug. Be strict and literal.",
			task: fill(prompt("judge.md"), { bug, findings: findingsForJudge(result.findings) }),
			tools: [],
			output: Judgement,
			outputDescription: "Submit whether a finding identifies the known bug.",
			check: (j) =>
				j.hit && !result.findings.some((f) => f.id === j.finding_id) ? "a hit must name an existing finding_id" : undefined,
			model: modelFor(ctx.models, "judge"),
		});
		return {
			...base,
			hit: judge.output?.hit ?? false,
			finding_id: judge.output?.finding_id,
			reasoning: judge.output?.reasoning ?? `judge failed: ${judge.usage.error}`,
			findings: result.findings.length,
			usage: caseUsage(result),
			judge_cost_usd: judge.usage.cost_usd,
			run: result,
			error: judge.output ? undefined : judge.usage.error,
		};
	} catch (err) {
		return {
			...base,
			hit: false,
			reasoning: "",
			findings: 0,
			usage: caseUsage(undefined),
			judge_cost_usd: 0,
			error: err instanceof Error ? err.message : String(err),
		};
	}
}

export function pct(n: number, d: number): string {
	return d === 0 ? "n/a" : `${((100 * n) / d).toFixed(1)}%`;
}

function csvCell(s: string): string {
	return `"${s.replaceAll('"', '""')}"`;
}

export function kTokens(n: number): string {
	return n >= 1e6 ? `${(n / 1e6).toFixed(2)}M` : `${Math.round(n / 1000)}k`;
}

export function summarize(
	results: CaseResult[],
	meta: { profile?: Profile; models: ModelConfig; startedAt: string; engine: EngineName },
): string {
	const scored = results.filter((r) => !r.error);
	const hits = scored.filter((r) => r.hit).length;
	const group = (key: "lane" | "confidence") => {
		const keys = [...new Set(results.map((r) => r[key]))].sort();
		return keys.map((k) => {
			const g = scored.filter((r) => r[key] === k);
			return `| ${k} | ${g.filter((r) => r.hit).length}/${g.length} | ${pct(g.filter((r) => r.hit).length, g.length)} |`;
		});
	};
	const sum = (f: (r: CaseResult) => number) => results.reduce((s, r) => s + f(r), 0);
	const cost = sum((r) => r.usage.cost_usd);
	const findings = scored.reduce((s, r) => s + r.findings, 0);
	const tools: Record<string, number> = {};
	for (const r of results) for (const [t, c] of Object.entries(r.usage.tools)) tools[t] = (tools[t] ?? 0) + c;
	const profileLabel = meta.profile
		? `${meta.profile.name}@${meta.profile.fingerprint}`
		: `in-repo@${fingerprint([ENGINE_PROMPTS_DIR])}`;
	const reviewModels = meta.engine === "pi" ? reviewModelsFor(meta.models) : [modelFor(meta.models, "review")];
	const modelLabel = reviewModels.map((m) => `${m.model} (${m.thinking})`).join(", ");
	return [
		`# Benchmark: ${profileLabel}, ${meta.engine} solo`,
		"",
		`- Started ${meta.startedAt}; ${reviewModels.length > 1 ? "models" : "model"} ${modelLabel}${Object.keys(meta.models.stages ?? {}).length ? ", with per-stage overrides" : ""}`,
		`- **Recall: ${hits}/${scored.length} (${pct(hits, scored.length)})**${results.length !== scored.length ? `, ${results.length - scored.length} case(s) errored and are not scored` : ""}`,
		`- ${findings} findings in total (${(findings / Math.max(1, scored.length)).toFixed(1)} per case); label them in labels.csv for precision`,
		`- Review cost $${cost.toFixed(2)} at list price ($${(cost / Math.max(1, results.length)).toFixed(2)} per case), plus $${sum((r) => r.judge_cost_usd).toFixed(2)} judging`,
		`- Tokens: ${kTokens(sum((r) => r.usage.input_tokens))} in, ${kTokens(sum((r) => r.usage.output_tokens))} out (${kTokens(sum((r) => r.usage.thinking_tokens))} thinking), ${kTokens(sum((r) => r.usage.cache_read_tokens))} cache read`,
		`- ${sum((r) => r.usage.tool_calls)} tool calls; mean review time ${(sum((r) => r.usage.seconds) / Math.max(1, results.length) / 60).toFixed(1)} min`,
		`- Tools: ${Object.entries(tools).sort((a, b) => b[1] - a[1]).map(([t, c]) => `${t} ${c}`).join(", ") || "none"}`,
		"",
		"| Lane | Hits | Recall |",
		"|---|---|---|",
		...group("lane"),
		"",
		"| Confidence | Hits | Recall |",
		"|---|---|---|",
		...group("confidence"),
		"",
		"| Case | Hit | Findings | Tokens in/out | Tools | Min | Cost | Judge |",
		"|---|---|---|---|---|---|---|---|",
		...results.map(
			(r) =>
				`| ${r.id} | ${r.error ? "error" : r.hit ? `yes (${r.finding_id})` : "no"} | ${r.findings} | ${kTokens(r.usage.input_tokens)}/${kTokens(r.usage.output_tokens)} | ${r.usage.tool_calls} | ${(r.usage.seconds / 60).toFixed(1)} | $${r.usage.cost_usd.toFixed(2)} | ${(r.error ?? r.reasoning).replaceAll("|", "\\|").replaceAll("\n", " ").slice(0, 160)} |`,
		),
		"",
	].join("\n");
}

export async function runBench(opts: {
	casesPath: string;
	only?: string[];
	repoPath: string;
	profile?: Profile;
	models: ModelConfig;
	engine: EngineName;
	outRoot: string;
	/** An interrupted run's directory: finished cases are kept, errored and missing ones run. */
	resumeDir?: string;
	log: (s: string) => void;
}): Promise<{ dir: string; results: CaseResult[] }> {
	const startedAt = new Date().toISOString();
	let cases = loadCases(opts.casesPath);
	if (opts.only?.length) cases = cases.filter((c) => opts.only!.includes(c.id));
	const stamp = startedAt.replace(/[-:]/g, "").replace(/\..*$/, "");
	const namePart = opts.profile?.name ?? "in-repo";
	const fpPart = opts.profile?.fingerprint ?? fingerprint([ENGINE_PROMPTS_DIR]);
	const reviewModels = opts.engine === "pi" ? reviewModelsFor(opts.models) : [modelFor(opts.models, "review")];
	const judgeModel = modelFor(opts.models, "judge");
	const modelConfigSpec = `${reviewModels.map((m) => `${m.model}:${m.thinking}:${m.serviceTier ?? ""}`).join(",")}|judge:${judgeModel.model}:${judgeModel.thinking}:${judgeModel.serviceTier ?? ""}`;
	const modelSig = createHash("sha256").update(modelConfigSpec).digest("hex").slice(0, 6);
	const prefix = `${namePart}-${fpPart}-${opts.engine}-solo-${modelSig}-`;
	let dir = join(opts.outRoot, `${prefix}${stamp}`);
	let results: CaseResult[] = [];
	if (opts.resumeDir) {
		dir = opts.resumeDir;
		const name = basename(dir.replace(/[\\/]+$/, ""));
		if (!name.startsWith(prefix))
			throw new Error(`cannot resume ${name}: it is not a ${prefix}* run (prompts, profile, engine or models differ)`);
		const wanted = new Set(cases.map((c) => c.id));
		const previous = (JSON.parse(readFileSync(join(dir, "results.json"), "utf8")) as CaseResult[]).filter((r) => !r.error);
		results = previous.filter((r) => wanted.has(r.id));
		const done = new Set(results.map((r) => r.id));
		const dropped = previous.length - results.length;
		opts.log(
			`Resuming ${name}: ${done.size} case(s) kept${dropped ? `, ${dropped} no longer in the case list dropped` : ""}, ${cases.filter((c) => !done.has(c.id)).length} to run`,
		);
		cases = cases.filter((c) => !done.has(c.id));
	}
	mkdirSync(dir, { recursive: true });
	for (const [i, c] of cases.entries()) {
		opts.log(`[${i + 1}/${cases.length}] ${c.id} (${c.lane}) on ${opts.engine}`);
		const r = await runCase(c, opts);
		results.push(r);
		opts.log(`  → ${r.error ? `error: ${r.error}` : r.hit ? `HIT ${r.finding_id}` : "miss"} ($${r.usage.cost_usd.toFixed(2)}, ${(r.usage.seconds / 60).toFixed(1)} min)`);
		writeFileSync(join(dir, "results.json"), `${JSON.stringify(results, null, 2)}\n`);
	}
	writeFileSync(
		join(dir, "summary.md"),
		summarize(results, { profile: opts.profile, models: opts.models, startedAt, engine: opts.engine }),
	);
	const labels = [
		"case,finding,model,kind,severity,title,file,line,judge_hit,label_real(yes/no),note",
		...results.flatMap((r) => {
			const fallbackModel = r.run?.usage.find((u) => u.model)?.model ?? "";
			return (r.run?.findings ?? []).map((f) =>
				[r.id, f.id, csvCell(f.model ?? fallbackModel), f.kind, f.severity, csvCell(f.title), f.locations[0]!.file, f.locations[0]!.line, r.finding_id === f.id ? "hit" : "", "", ""].join(","),
			);
		}),
	];
	if (!existsSync(join(dir, "labels.csv"))) writeFileSync(join(dir, "labels.csv"), `${labels.join("\n")}\n`);
	return { dir, results };
}
