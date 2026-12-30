/** RunResult → review.md and concise terminal summary. */
import {
	type Finding,
	formatMergeAssessment,
	type HygieneItem,
	type Location,
	type RunResult,
	STOPPED_EARLY_NO_FINDINGS,
	STOPPED_EARLY_NOTICE,
} from "../core/schema.ts";

function where(loc: Location): string {
	const range = loc.end_line && loc.end_line !== loc.line ? `${loc.line}-${loc.end_line}` : `${loc.line}`;
	return `${loc.file}:${range}${loc.side === "base" ? " (base)" : ""}`;
}

function lang(file: string): string {
	if (/\.(cc|cpp|cxx|h|hh|hpp|c)$/.test(file)) return "cpp";
	if (/\.(ts|tsx|mts|cts)$/.test(file)) return "ts";
	if (/\.(js|jsx|mjs|cjs)$/.test(file)) return "js";
	if (file.endsWith(".py")) return "python";
	if (file.endsWith(".rs")) return "rust";
	if (file.endsWith(".go")) return "go";
	if (file.endsWith(".tcl")) return "tcl";
	if (file.endsWith(".sh")) return "sh";
	return "";
}

function fence(code: string, language: string): string {
	const body = code.trimEnd();
	const longest = Math.max(0, ...(body.match(/`+/g) ?? []).map((r) => r.length));
	const ticks = "`".repeat(Math.max(3, longest + 1));
	return `${ticks}${language}\n${body}\n${ticks}`;
}

function areas(files: string[]): string[] {
	return [...new Set(files.map((f) => f.split("/").slice(0, 2).join("/")))].sort();
}

function renderFinding(f: Finding): string {
	const loc = f.locations[0]!;
	const lines = [
		`### ${f.id}. \`${where(loc)}\`: ${f.kind} [${f.severity}]: ${f.title}`,
		"",
		`- **Trigger:** ${f.trigger}`,
		`- **Consequence:** ${f.consequence}`,
		"",
		f.proof.trim(),
		"",
	];
	for (const l of f.locations) lines.push(`\`${where(l)}\``, "", fence(l.code_snippet, lang(l.file)), "");
	if (f.suggestion !== undefined) lines.push("Suggested replacement:", "", fence(f.suggestion.replace(/\n$/, ""), lang(loc.file)), "");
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
		t.kind === "pr"
			? `PR #${t.pr}: ${t.title ?? ""}`
			: t.kind === "commit"
				? `Commit ${t.head.slice(0, 12)}: ${t.title ?? ""}`
				: `Range ${t.base.slice(0, 12)}..${t.head.slice(0, 12)}`;
	const flagged = r.hygiene.filter((h) => h.status === "flag");
	const failed = r.usage.filter((u) => u.error);
	const bugs = r.findings.filter((f) => f.kind === "bug");
	const questions = r.findings.filter((f) => f.kind === "question");

	const metaLines = [
		`- **Areas:** ${areas(t.files).join(", ") || "none"}`,
		`- **Change:** ${t.files.length} files, +${t.additions} −${t.deletions}, \`${t.base.slice(0, 12)}..${t.head.slice(0, 12)}\`${t.url ? ` ([PR](${t.url}))` : ""}`,
		`- **Run:** engine ${r.engine} (${r.tools_mode})${r.profile ? `, profile ${r.profile}` : ""}@${r.profile_fingerprint}, openroad-review ${r.tool_version}, ${r.totals.seconds}s, ${r.totals.input_tokens.toLocaleString("en")} in / ${r.totals.output_tokens.toLocaleString("en")} out tokens, $${r.totals.cost_usd.toFixed(2)}`,
	];
	if (r.discovered_docs.length) metaLines.push(`- **Repo docs:** ${r.discovered_docs.join(", ")}`);
	if (r.discovered_skills.length) metaLines.push(`- **Repo skills:** ${r.discovered_skills.join(", ")}`);
	if (r.labels?.length) metaLines.push(`- **Suggested labels:** ${r.labels.join(", ")}`);

	const out: string[] = [
		`# ${heading.trim()}`,
		"",
		"> Draft by openroad-review. Every item is a claim to check before posting.",
		"",
		...metaLines,
		"",
	];
	if (failed.length) {
		out.push(
			`> **Warning:** ${failed.length} stage(s) failed: ${failed.map((u) => `${u.stage} (${u.error})`).join("; ")}. The review is incomplete.`,
			"",
		);
	}

	if (r.stopped_early) out.push(`> **Stopped early:** ${STOPPED_EARLY_NOTICE}`, "");

	out.push(
		"## Merge assessment",
		"",
		formatMergeAssessment(r.merge_assessment, {
			blobUrl: t.kind === "pr" && t.repo.includes("/") ? `https://github.com/${t.repo}/blob/${t.head}` : undefined,
		}),
		"",
	);
	const noFindings = r.stopped_early ? STOPPED_EARLY_NO_FINDINGS : "No correctness findings.";
	out.push("## Findings", "");
	if (bugs.length === 0 && questions.length === 0) out.push(noFindings, "");
	for (const f of bugs) out.push(renderFinding(f));
	if (questions.length) {
		out.push("### Questions for the author", "");
		for (const f of questions) out.push(renderFinding(f));
	}
	if (flagged.length) out.push("## Hygiene flags", "", renderHygiene(flagged), "");

	out.push("## Overall", "");
	const verdict =
		bugs.length > 0
			? `${bugs.length} bug(s) to confirm before approval${questions.length ? `, plus ${questions.length} question(s)` : ""}.`
			: questions.length > 0
				? `No proven bugs; ${questions.length} question(s) to put to the author.`
				: noFindings;
	out.push(`${verdict}${flagged.length ? ` ${flagged.length} hygiene item(s) flagged.` : ""}`, "");
	return out.join("\n");
}

/** A short terminal summary; the full draft is in review.md. */
export function renderSummary(r: RunResult, reviewPath: string): string {
	const a = r.merge_assessment;
	const lines = [
		"",
		`Merge assessment: ${a ? `${a.verdict} (risk ${a.risk})` : "none (review incomplete)"}.`,
		`${r.findings.filter((f) => f.kind === "bug").length} bug(s), ${r.findings.filter((f) => f.kind === "question").length} question(s), ${r.hygiene.filter((h) => h.status === "flag").length} hygiene flag(s). $${r.totals.cost_usd.toFixed(2)}, ${r.totals.seconds}s.`,
	];
	if (r.labels?.length) lines.push(`Suggested labels: ${r.labels.join(", ")}.`);
	if (r.stopped_early) lines.push(`Stopped early: ${STOPPED_EARLY_NOTICE}`);
	for (const f of r.findings) lines.push(`  ${f.id} ${f.kind} [${f.severity}] ${where(f.locations[0]!)}: ${f.title}`);
	lines.push("", `Draft: ${reviewPath}`);
	return lines.join("\n");
}
