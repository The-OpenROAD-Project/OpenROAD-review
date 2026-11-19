/** RunResult → review.md, in the priority layout of OpenROAD's review-pr skill. */
import type { Finding, HygieneItem, Location, RunResult } from "../core/schema.ts";

const PRIORITY_OF_CHECK: Record<string, number> = { "qor-impact": 2, tests: 3, "bazel-registration": 3 };

function where(loc: Location): string {
	const range = loc.end_line && loc.end_line !== loc.line ? `${loc.line}-${loc.end_line}` : `${loc.line}`;
	return `${loc.file}:${range}${loc.side === "base" ? " (base)" : ""}`;
}

function lang(file: string): string {
	if (/\.(cc|cpp|cxx|h|hh|hpp|c)$/.test(file)) return "cpp";
	if (file.endsWith(".tcl")) return "tcl";
	if (file.endsWith(".py")) return "python";
	return "";
}

function fence(code: string, language: string): string {
	const ticks = code.includes("```") ? "````" : "```";
	return `${ticks}${language}\n${code.trimEnd()}\n${ticks}`;
}

function modules(files: string[]): string[] {
	return [...new Set(files.map((f) => f.match(/^openroad\/([^/]+)\//)?.[1] ?? f.split("/")[0]!))].sort();
}

function renderFinding(f: Finding): string {
	const loc = f.locations[0]!;
	const lines = [
		`### ${f.id}. \`${where(loc)}\`: ${f.kind} [${f.severity}]: ${f.title}`,
		"",
		`- **Trigger:** ${f.trigger}`,
		`- **Consequence:** ${f.consequence}`,
		`- **Raised by:** ${f.lanes.join(", ") || "n/a"}`,
		"",
		f.proof.trim(),
		"",
	];
	for (const l of f.locations) lines.push(`\`${where(l)}\``, "", fence(l.code_snippet, lang(l.file)), "");
	if (f.beat_dismissals.length) {
		lines.push("<details><summary>Dismissals this finding overruled</summary>", "");
		for (const d of f.beat_dismissals) lines.push(`- ${d}`);
		lines.push("", "</details>", "");
	}
	return lines.join("\n");
}

function renderHygiene(items: HygieneItem[]): string {
	return items
		.map((h) => `- ${h.file ? `\`${h.file}${h.line ? `:${h.line}` : ""}\` ` : ""}**${h.check}**: ${h.note}`)
		.join("\n");
}

export function renderMarkdown(r: RunResult): string {
	const t = r.target;
	const heading =
		t.kind === "pr" ? `PR #${t.pr}: ${t.title ?? ""}` : t.kind === "commit" ? `Commit ${t.head.slice(0, 12)}: ${t.title ?? ""}` : `Range ${t.base.slice(0, 12)}..${t.head.slice(0, 12)}`;
	const flagged = r.hygiene.filter((h) => h.status === "flag");
	const byPriority = (p: number) => flagged.filter((h) => (PRIORITY_OF_CHECK[h.check] ?? 4) === p);
	const failed = r.usage.filter((u) => u.error);
	const bugs = r.findings.filter((f) => f.kind === "bug");
	const questions = r.findings.filter((f) => f.kind === "question");

	const out: string[] = [
		`# ${heading.trim()}`,
		"",
		"> Draft by or-review. Every item is a claim to check before anything goes on the PR.",
		"",
		`- **Modules:** ${modules(t.files).join(", ")}`,
		`- **Change:** ${t.files.length} files, +${t.additions} −${t.deletions}, \`${t.base.slice(0, 12)}..${t.head.slice(0, 12)}\`${t.url ? ` ([PR](${t.url}))` : ""}`,
		`- **Lanes:** ${r.lanes_run.join(", ")}`,
		`- **Run:** profile ${r.profile}@${r.profile_fingerprint}, or-review ${r.tool_version}, ${r.totals.seconds}s, ${r.totals.input_tokens.toLocaleString("en")} in / ${r.totals.output_tokens.toLocaleString("en")} out tokens, $${r.totals.cost_usd.toFixed(2)}`,
		"",
		`**Focus:** ${r.plan.focus}`,
		"",
	];
	if (failed.length)
		out.push(`> **Warning:** ${failed.length} stage(s) failed: ${failed.map((u) => `${u.stage} (${u.error})`).join("; ")}. The review is incomplete.`, "");

	out.push("## Priority 1 (correctness)", "");
	if (bugs.length === 0 && questions.length === 0) out.push("No correctness findings survived verification.", "");
	for (const f of bugs) out.push(renderFinding(f));
	if (questions.length) {
		out.push("### Questions for the author", "");
		for (const f of questions) out.push(renderFinding(f));
	}
	if (byPriority(2).length) out.push("## Priority 2 (QoR)", "", renderHygiene(byPriority(2)), "");
	if (byPriority(3).length) out.push("## Priority 3 (testing)", "", renderHygiene(byPriority(3)), "");
	if (byPriority(4).length) out.push("## Priority 4-6 (architecture / process)", "", renderHygiene(byPriority(4)), "");

	out.push("## Overall", "");
	const verdict =
		bugs.length > 0
			? `${bugs.length} bug(s) to confirm before approval${questions.length ? `, plus ${questions.length} question(s)` : ""}.`
			: questions.length > 0
				? `No proven bugs; ${questions.length} question(s) to put to the author.`
				: "No correctness findings.";
	out.push(`${verdict}${flagged.length ? ` ${flagged.length} hygiene item(s) flagged.` : ""}`, "");

	if (r.dropped.length) {
		out.push("<details><summary>Candidates ruled out during verification</summary>", "");
		for (const d of r.dropped) out.push(`- **${d.title}** (${d.from.join(", ")}): ${d.reason}`);
		out.push("", "</details>", "");
	}
	return out.join("\n");
}

/** A short terminal summary; the full draft is in review.md. */
export function renderSummary(r: RunResult, runDir: string): string {
	const lines = [
		"",
		`${r.findings.filter((f) => f.kind === "bug").length} bug(s), ${r.findings.filter((f) => f.kind === "question").length} question(s), ${r.hygiene.filter((h) => h.status === "flag").length} hygiene flag(s). $${r.totals.cost_usd.toFixed(2)}, ${r.totals.seconds}s.`,
	];
	for (const f of r.findings) lines.push(`  ${f.id} ${f.kind} [${f.severity}] ${where(f.locations[0]!)}: ${f.title}`);
	lines.push("", `Draft: ${runDir}`);
	return lines.join("\n");
}
