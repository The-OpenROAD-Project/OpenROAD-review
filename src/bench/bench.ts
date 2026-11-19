/**
 * `or-review bench`: review every benchmark case's introducing commit, ask a
 * judge whether any finding is the known bug, and report recall overall, per
 * lane and per confidence. Findings also go to labels.csv, where a person marks
 * each one real or not to measure precision. (docs/benchmark-format.md)
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import { runStage } from "../core/agent.ts";
import type { Profile } from "../core/profile.ts";
import { type ModelConfig, fill, modelFor, prompt, review } from "../core/review.ts";
import type { Finding, RunResult } from "../core/schema.ts";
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

export interface CaseResult {
	id: string;
	lane: string;
	confidence: string;
	hit: boolean;
	finding_id?: string;
	reasoning: string;
	findings: number;
	cost_usd: number;
	seconds: number;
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
	ctx: { repoPath: string; profile: Profile; models: ModelConfig; concurrency: number; log: (s: string) => void },
): Promise<CaseResult> {
	const base = { id: c.id, lane: c.lane, confidence: c.confidence };
	try {
		const spec = c.range
			? { kind: "range" as const, base: c.range.split("..")[0]!, head: c.range.split("..").at(-1)! }
			: { kind: "commit" as const, rev: c.Commit };
		const target = await resolveTarget(spec, { repoPath: ctx.repoPath, repo: ctx.profile.repo, remoteUrl: ctx.profile.remoteUrl });
		const { result } = await review({
			target,
			repoPath: ctx.repoPath,
			profile: ctx.profile,
			models: ctx.models,
			concurrency: ctx.concurrency,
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
			cost_usd: result.totals.cost_usd + judge.usage.cost_usd,
			seconds: result.totals.seconds + judge.usage.seconds,
			run: result,
			error: judge.output ? undefined : judge.usage.error,
		};
	} catch (err) {
		return { ...base, hit: false, reasoning: "", findings: 0, cost_usd: 0, seconds: 0, error: err instanceof Error ? err.message : String(err) };
	}
}

function pct(n: number, d: number): string {
	return d === 0 ? "n/a" : `${((100 * n) / d).toFixed(1)}%`;
}

function csvCell(s: string): string {
	return `"${s.replaceAll('"', '""')}"`;
}

export function summarize(results: CaseResult[], meta: { profile: Profile; models: ModelConfig; startedAt: string }): string {
	const scored = results.filter((r) => !r.error);
	const hits = scored.filter((r) => r.hit).length;
	const group = (key: "lane" | "confidence") => {
		const keys = [...new Set(results.map((r) => r[key]))].sort();
		return keys.map((k) => {
			const g = scored.filter((r) => r[key] === k);
			return `| ${k} | ${g.filter((r) => r.hit).length}/${g.length} | ${pct(g.filter((r) => r.hit).length, g.length)} |`;
		});
	};
	const cost = results.reduce((s, r) => s + r.cost_usd, 0);
	const findings = scored.reduce((s, r) => s + r.findings, 0);
	return [
		`# Benchmark: ${meta.profile.name}@${meta.profile.fingerprint}`,
		"",
		`- Started ${meta.startedAt}; model ${meta.models.default.model} (${meta.models.default.thinking})${Object.keys(meta.models.stages ?? {}).length ? ", with per-stage overrides" : ""}`,
		`- **Recall: ${hits}/${scored.length} (${pct(hits, scored.length)})**${results.length !== scored.length ? `, ${results.length - scored.length} case(s) errored and are not scored` : ""}`,
		`- ${findings} findings in total (${(findings / Math.max(1, scored.length)).toFixed(1)} per case); label them in labels.csv for precision`,
		`- Cost $${cost.toFixed(2)} ($${(cost / Math.max(1, results.length)).toFixed(2)} per case)`,
		"",
		"| Lane | Hits | Recall |",
		"|---|---|---|",
		...group("lane"),
		"",
		"| Confidence | Hits | Recall |",
		"|---|---|---|",
		...group("confidence"),
		"",
		"| Case | Hit | Findings | Cost | Judge |",
		"|---|---|---|---|---|",
		...results.map(
			(r) =>
				`| ${r.id} | ${r.error ? "error" : r.hit ? `yes (${r.finding_id})` : "no"} | ${r.findings} | $${r.cost_usd.toFixed(2)} | ${(r.error ?? r.reasoning).replaceAll("|", "\\|").replaceAll("\n", " ").slice(0, 200)} |`,
		),
		"",
	].join("\n");
}

export async function runBench(opts: {
	casesPath: string;
	only?: string[];
	repoPath: string;
	profile: Profile;
	models: ModelConfig;
	concurrency: number;
	outRoot: string;
	log: (s: string) => void;
}): Promise<{ dir: string; results: CaseResult[] }> {
	const startedAt = new Date().toISOString();
	let cases = loadCases(opts.casesPath);
	if (opts.only?.length) cases = cases.filter((c) => opts.only!.includes(c.id));
	const dir = join(opts.outRoot, `${opts.profile.name}-${opts.profile.fingerprint}-${startedAt.replace(/[-:]/g, "").replace(/\..*$/, "")}`);
	mkdirSync(dir, { recursive: true });
	const results: CaseResult[] = [];
	// Cases run one at a time; each review already runs its stages in parallel.
	for (const [i, c] of cases.entries()) {
		opts.log(`[${i + 1}/${cases.length}] ${c.id} (${c.lane})`);
		const r = await runCase(c, { ...opts, log: opts.log });
		results.push(r);
		opts.log(`  → ${r.error ? `error: ${r.error}` : r.hit ? `HIT ${r.finding_id}` : "miss"} ($${r.cost_usd.toFixed(2)})`);
		writeFileSync(join(dir, "results.json"), `${JSON.stringify(results, null, 2)}\n`);
	}
	writeFileSync(join(dir, "summary.md"), summarize(results, { profile: opts.profile, models: opts.models, startedAt }));
	const labels = [
		"case,finding,kind,severity,title,file,line,judge_hit,label_real(yes/no),note",
		...results.flatMap((r) =>
			(r.run?.findings ?? []).map((f) =>
				[r.id, f.id, f.kind, f.severity, csvCell(f.title), f.locations[0]!.file, f.locations[0]!.line, r.finding_id === f.id ? "hit" : "", "", ""].join(","),
			),
		),
	];
	if (!existsSync(join(dir, "labels.csv"))) writeFileSync(join(dir, "labels.csv"), `${labels.join("\n")}\n`);
	return { dir, results };
}
