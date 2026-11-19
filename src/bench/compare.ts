/**
 * `or-review bench-compare <dir> <dir> …`: puts benchmark runs side by side:
 * recall, findings, tokens, tool calls by tool, time and list-price cost, per
 * run and per case. Runs are typically the same cases on different engines
 * (pi, agy) or modes (pipeline, solo) at the same model.
 */
import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { type CaseResult, kTokens, pct } from "./bench.ts";

interface Run {
	label: string;
	dir: string;
	results: CaseResult[];
}

export function loadRun(dir: string): Run {
	const results = JSON.parse(readFileSync(join(dir, "results.json"), "utf8")) as CaseResult[];
	const first = results[0];
	const label = first ? `${first.engine} ${first.mode}` : basename(dir);
	return { label, dir, results };
}

function totals(run: Run) {
	const rs = run.results;
	const scored = rs.filter((r) => !r.error);
	const sum = (f: (r: CaseResult) => number) => rs.reduce((s, r) => s + f(r), 0);
	const tools: Record<string, number> = {};
	for (const r of rs) for (const [t, c] of Object.entries(r.usage.tools)) tools[t] = (tools[t] ?? 0) + c;
	return {
		cases: rs.length,
		scored: scored.length,
		hits: scored.filter((r) => r.hit).length,
		findings: scored.reduce((s, r) => s + r.findings, 0),
		input: sum((r) => r.usage.input_tokens),
		output: sum((r) => r.usage.output_tokens),
		thinking: sum((r) => r.usage.thinking_tokens),
		cacheRead: sum((r) => r.usage.cache_read_tokens),
		toolCalls: sum((r) => r.usage.tool_calls),
		tools,
		cost: sum((r) => r.usage.cost_usd),
		minutes: sum((r) => r.usage.seconds) / 60,
		failedStages: sum((r) => r.usage.failed_stages),
	};
}

export function compareRuns(dirs: string[]): string {
	const runs = dirs.map(loadRun);
	const t = runs.map(totals);
	const col = (f: (x: ReturnType<typeof totals>, i: number) => string) => t.map(f).join(" | ");
	const header = `| | ${runs.map((r) => r.label).join(" | ")} |`;
	const sep = `|---|${runs.map(() => "---").join("|")}|`;
	const per = (x: ReturnType<typeof totals>, v: number, digits = 2) => (v / Math.max(1, x.cases)).toFixed(digits);
	const lines = [
		"# Engine comparison",
		"",
		...runs.map((r) => `- **${r.label}**: \`${r.dir}\``),
		"",
		"Cost is at the model's API list price, computed from each engine's token counts the same way, so it compares even when an engine bills through a subscription. Output tokens include thinking.",
		"",
		header,
		sep,
		`| Recall | ${col((x) => `**${x.hits}/${x.scored} (${pct(x.hits, x.scored)})**`)} |`,
		`| Findings per case | ${col((x) => per(x, x.findings, 1))} |`,
		`| Cost per case | ${col((x) => `$${per(x, x.cost)}`)} |`,
		`| Cost per hit | ${col((x) => (x.hits ? `$${(x.cost / x.hits).toFixed(2)}` : "n/a"))} |`,
		`| Minutes per case (wall) | ${col((x) => per(x, x.minutes, 1))} |`,
		`| Input tokens per case | ${col((x) => kTokens(x.input / Math.max(1, x.cases)))} |`,
		`| Output tokens per case (thinking) | ${col((x) => `${kTokens(x.output / Math.max(1, x.cases))} (${kTokens(x.thinking / Math.max(1, x.cases))})`)} |`,
		`| Cache-read tokens per case | ${col((x) => kTokens(x.cacheRead / Math.max(1, x.cases)))} |`,
		`| Tool calls per case | ${col((x) => per(x, x.toolCalls, 0))} |`,
		`| Failed stages | ${col((x) => String(x.failedStages))} |`,
		`| Errored cases | ${col((x) => String(x.cases - x.scored))} |`,
		"",
		"## Tool calls by tool",
		"",
		header,
		sep,
	];
	const toolNames = [...new Set(t.flatMap((x) => Object.keys(x.tools)))].sort(
		(a, b) => t.reduce((s, x) => s + (x.tools[b] ?? 0), 0) - t.reduce((s, x) => s + (x.tools[a] ?? 0), 0),
	);
	for (const name of toolNames) lines.push(`| ${name} | ${col((x) => String(x.tools[name] ?? 0))} |`);
	lines.push("", "## Per case", "", `| Case | Lane | ${runs.map((r) => r.label).join(" | ")} |`, `|---|---|${runs.map(() => "---").join("|")}|`);
	const ids = [...new Set(runs.flatMap((r) => r.results.map((c) => c.id)))];
	for (const id of ids) {
		const lane = runs.flatMap((r) => r.results).find((c) => c.id === id)?.lane ?? "";
		const cells = runs.map((r) => {
			const c = r.results.find((x) => x.id === id);
			if (!c) return "—";
			const verdict = c.error ? "error" : c.hit ? "**hit**" : "miss";
			return `${verdict}, ${c.findings} f, $${c.usage.cost_usd.toFixed(2)}, ${(c.usage.seconds / 60).toFixed(0)}m, ${c.usage.tool_calls} tools`;
		});
		lines.push(`| ${id} | ${lane} | ${cells.join(" | ")} |`);
	}
	lines.push("");
	return lines.join("\n");
}
