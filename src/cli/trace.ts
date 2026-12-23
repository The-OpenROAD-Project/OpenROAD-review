/**
 * Readable trace of a review for audit logs (`--trace`): every tool call with
 * its arguments, the model's thought summaries and its interim prose.
 *
 * Model output is shaped by untrusted PR content, so every line is neutralised
 * against GitHub Actions workflow commands (`::cmd::` and `##[cmd]`) before it
 * reaches the job log.
 */
import type { StageEvent } from "../core/agent.ts";
import type { RunResult, StageUsage } from "../core/schema.ts";

const MAX_ARGS = 300;
const MAX_TEXT = 4000;

/** Breaks a leading `::` or `##[` so the runner cannot read the line as a workflow command. */
export function neutralizeWorkflowCommands(line: string): string {
	return line.replace(/^(\s*)(::|##\[)/, (_, ws: string, cmd: string) => `${ws}${cmd[0]} ${cmd.slice(1)}`);
}

function clip(s: string, max: number): string {
	return s.length > max ? `${s.slice(0, max)}… (${s.length - max} more chars)` : s;
}

/** `read {"path":"src/a.cc","offset":10}` → `read path=src/a.cc offset=10`. */
export function formatToolArgs(args: unknown): string {
	if (args === undefined || args === null) return "";
	if (typeof args !== "object") return clip(String(args), MAX_ARGS);
	const parts = Object.entries(args as Record<string, unknown>).map(
		([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`,
	);
	return clip(parts.join(" ").replace(/\s+/g, " "), MAX_ARGS);
}

/** The log lines for one stage event, or none for events the trace does not show. */
export function traceLines(e: StageEvent): string[] {
	const tag = `[${e.stage}]`;
	let lines: string[];
	switch (e.type) {
		case "tool":
			lines = [`${tag} → ${e.tool} ${formatToolArgs(e.args)}`.trimEnd()];
			break;
		case "tool_error":
			lines = [`${tag} ✗ ${e.tool}: ${clip(e.message.replace(/\s+/g, " "), MAX_ARGS)}`];
			break;
		case "thought":
		case "text": {
			const label = e.type === "thought" ? "thinking" : "says";
			const body = clip(e.text.trim(), MAX_TEXT).split(/\r?\n/);
			lines = [`${tag} ${label}:`, ...body.map((l) => `${tag}   ${l}`)];
			break;
		}
		default:
			return [];
	}
	return lines.map(neutralizeWorkflowCommands);
}

/** `, tier priority 20, standard 2`: model calls by the tier Google used. Empty when the run asked for no tier. */
export function tierNote(u: Pick<StageUsage, "service_tiers">): string {
	const counts = Object.entries(u.service_tiers ?? {}).map(([tier, n]) => `${tier} ${n}`);
	return counts.length ? `, tier ${counts.join(", ")}` : "";
}

/** Markdown for `$GITHUB_STEP_SUMMARY`: one row per stage. */
export function stepSummary(result: RunResult): string {
	const rows = result.usage.map(
		(u) =>
			`| ${u.stage} | ${u.error ? "failed" : "ok"} | ${u.seconds}s | ${u.tool_calls} | ${u.input_tokens} / ${u.output_tokens} | $${u.cost_usd.toFixed(2)}${tierNote(u)} |`,
	);
	return [
		"### OpenROAD Review",
		"",
		`${result.findings.length} finding(s), ${result.hygiene.length} hygiene item(s), ${result.totals.seconds}s, $${result.totals.cost_usd.toFixed(2)}. The full transcripts are in the run's artifact.`,
		"",
		"| Stage | Status | Time | Tool calls | Tokens in / out | Cost |",
		"|---|---|---|---|---|---|",
		...rows,
		"",
	].join("\n");
}
