/**
 * Readable trace of a review for audit logs (`--trace`): every tool call with
 * its arguments, the model's thought summaries and its interim prose, and the
 * timing, tokens, retries and errors of every model request.
 *
 * Model output is shaped by untrusted PR content, so every line is neutralised
 * against GitHub Actions workflow commands (`::cmd::` and `##[cmd]`) before it
 * reaches the job log.
 */
import type { StageEvent } from "../core/agent.ts";
import { type RunResult, type StageUsage, STOPPED_EARLY_NOTICE } from "../core/schema.ts";
import type { TurnEvent, TurnTokens } from "../core/turn-log.ts";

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

const turnName = (e: { turn: number; attempt: number }) => `turn ${e.turn}${e.attempt > 1 ? `, attempt ${e.attempt}` : ""}`;
const tokenText = (t: TurnTokens) => `tokens ${t.input} in, ${t.cache_read} cached, ${t.output} out`;
const errorText = (error?: string) => (error ? `, error: ${clip(error.replace(/\s+/g, " "), MAX_ARGS)}` : "");

/** One line for each finished model request and each retry. */
function modelLines(e: TurnEvent): string[] {
	switch (e.type) {
		case "turn":
			return [`${turnName(e)}: waited ${e.wait_seconds}s, took ${e.seconds}s, ${tokenText(e.tokens)}${errorText(e.error)}`];
		case "compaction":
			return [`context compaction: ${e.seconds === undefined ? "" : `took ${e.seconds}s, `}${tokenText(e.tokens)}${errorText(e.error)}`];
		case "retry":
			return [`${retryName(e)}: retry ${e.retry} of ${e.max_retries} in ${e.delay_seconds}s${errorText(e.error)}`];
		default:
			return [];
	}
}

const retryName = (e: { turn?: number }) => (e.turn === undefined ? "context compaction" : `turn ${e.turn}`);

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
		case "model":
			lines = modelLines(e.event).map((l) => `${tag} ${l}`);
			break;
		default:
			return [];
	}
	return lines.map(neutralizeWorkflowCommands);
}

/** Where a killed run was: the request in flight has no `turn` line of its own yet. `seconds` is the time since `last`. */
export function stopLine(signal: string, last: TurnEvent | undefined, seconds: number): string {
	const at = () => {
		switch (last?.type) {
			case "request":
				return `in ${turnName(last)}, after ${seconds}s without a response`;
			case "response":
				return `in ${turnName(last)}, which waited ${last.wait_seconds}s and was still writing ${seconds}s later, ${tokenText(last.tokens)} reported so far`;
			case "retry":
				return `in ${retryName(last)}, ${seconds}s into the ${last.delay_seconds}s delay before retry ${last.retry}`;
			case "compaction_start":
				return `in a context compaction, after ${seconds}s without a result`;
			case "turn":
				return `${seconds}s after the response of ${turnName(last)}`;
			case "compaction":
				return `${seconds}s after a context compaction`;
			default:
				return "before the first model request";
		}
	};
	return `Stopped by ${signal} ${at()}.`;
}

/** `, tier priority 20, standard 2`: model calls by the tier Google used. Empty when the run asked for no tier. */
export function tierNote(u: Pick<StageUsage, "service_tiers">): string {
	const counts = Object.entries(u.service_tiers ?? {}).map(([tier, n]) => `${tier} ${n}`);
	return counts.length ? `, tier ${counts.join(", ")}` : "";
}

/** Markdown for `$GITHUB_STEP_SUMMARY`: one row per stage. */
export function stepSummary(result: RunResult): string {
	const reviewByStage = new Map((result.reviews ?? []).map((r) => [r.stage, r]));
	const rows = result.usage.map((u) => {
		const stageStopped = result.reviews ? reviewByStage.get(u.stage)?.stopped_early : result.stopped_early;
		const status = u.error ? "failed" : stageStopped ? "stopped early" : "ok";
		return `| ${u.stage} | ${status} | ${u.seconds}s | ${u.tool_calls} | ${u.input_tokens} / ${u.output_tokens} | $${u.cost_usd.toFixed(2)}${tierNote(u)} |`;
	});
	return [
		"### OpenROAD Review",
		"",
		...(result.stopped_early ? [`**Stopped early.** ${STOPPED_EARLY_NOTICE}`, ""] : []),
		`${result.findings.length} finding(s), ${result.hygiene.length} hygiene item(s), ${result.totals.seconds}s, $${result.totals.cost_usd.toFixed(2)}. The full transcripts are in the run's artifact.`,
		"",
		"| Stage | Status | Time | Tool calls | Tokens in / out | Cost |",
		"|---|---|---|---|---|---|",
		...rows,
		"",
	].join("\n");
}
