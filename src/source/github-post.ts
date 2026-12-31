/**
 * Posts a review to a GitHub pull request when `--post` is explicitly passed.
 * Always submits `event: "COMMENT"` (never `APPROVE` or `REQUEST_CHANGES`).
 * Findings whose primary location lands on a diff line become inline review
 * comments; the merge assessment, off-diff findings and flagged hygiene items
 * go in the review body. The assessment is advisory text, never an approval.
 */
import { renameSync, writeFileSync } from "node:fs";
import { matchLabelAllowlist } from "../core/labels.ts";
import {
	effectivePrimaryAssessment,
	type Finding,
	formatMergeAssessment,
	type HygieneItem,
	type Location,
	type MergeAssessment,
	modelDisplayName,
	type ModelReview,
	primaryModelReview,
	type RunResult,
	type Severity,
	shortModelId,
	STOPPED_EARLY_NO_FINDINGS,
	STOPPED_EARLY_NOTICE,
} from "../core/schema.ts";

/** Safe ceiling below GitHub's 65,536-character PR review body limit. */
export const MAX_REVIEW_BODY_CHARS = 60_000;

/** Hidden HTML marker embedded in review and inline comment bodies so CI can identify prior bot reviews. */
export const REVIEW_MARKER = "<!-- openroad-review -->";

export interface InlineReviewComment {
	path: string;
	line: number;
	side: "RIGHT";
	start_line?: number;
	start_side?: "RIGHT";
	body: string;
}

export interface PullRequestReviewPayload {
	commit_id: string;
	event: "COMMENT";
	body: string;
	comments: InlineReviewComment[];
}

/** Context lines GitHub shows around each change in a pull request diff. */
export const GITHUB_DIFF_CONTEXT = 3;

/**
 * Parses a unified diff and returns, for each head-side file path, the set of
 * 1-based head line numbers GitHub accepts inline review comments on: added
 * lines, plus context lines within `context` lines of a change. The diff may
 * carry more context than GitHub shows (the reviewer reads it at -U5); lines
 * beyond GitHub's context are rejected with "Line could not be resolved".
 */
export function parseDiffHeadLines(diff: string, context = GITHUB_DIFF_CONTEXT): Map<string, Set<number>> {
	const map = new Map<string, Set<number>>();
	let currentFile: string | undefined;
	let headLine = 0;
	let inHunk = false;
	// One entry per hunk body line: head line number for context/added lines
	// (undefined for removed), and whether the line is a change.
	let entries: { head?: number; change: boolean }[] = [];

	const flush = () => {
		if (currentFile && entries.length > 0) {
			const set = map.get(currentFile)!;
			let lastChange = Number.NEGATIVE_INFINITY;
			const distance = entries.map((e, i) => {
				if (e.change) lastChange = i;
				return i - lastChange;
			});
			let nextChange = Number.POSITIVE_INFINITY;
			for (let i = entries.length - 1; i >= 0; i--) {
				const e = entries[i]!;
				if (e.change) nextChange = i;
				if (e.head === undefined) continue;
				if (e.change || Math.min(distance[i]!, nextChange - i) <= context) set.add(e.head);
			}
		}
		entries = [];
	};

	for (const line of diff.split("\n")) {
		if (line.startsWith("diff --git ")) {
			flush();
			currentFile = undefined;
			inHunk = false;
			continue;
		}
		const hunk = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
		if (hunk && currentFile) {
			flush();
			headLine = Number(hunk[1]);
			inHunk = true;
			continue;
		}
		if (!inHunk && line.startsWith("+++ ")) {
			const raw = line.slice(4).trim();
			if (raw === "/dev/null") {
				currentFile = undefined;
			} else {
				currentFile = raw.startsWith("b/") ? raw.slice(2) : raw;
				if (!map.has(currentFile)) map.set(currentFile, new Set());
			}
			continue;
		}
		if (!inHunk || !currentFile) continue;
		if (line.startsWith("+")) {
			entries.push({ head: headLine++, change: true });
		} else if (line.startsWith(" ")) {
			entries.push({ head: headLine++, change: false });
		} else if (line.startsWith("-")) {
			entries.push({ change: true });
		} else if (line.startsWith("\\")) {
			// "\ No newline at end of file" — does not advance line numbers.
		} else {
			flush();
			inHunk = false;
		}
	}
	flush();
	return map;
}

function formatLocation(loc: Location): string {
	const range = loc.end_line && loc.end_line !== loc.line ? `${loc.line}-${loc.end_line}` : `${loc.line}`;
	return `${loc.file}:${range}${loc.side === "base" ? " (base)" : ""}`;
}

const SEVERITY_EMOJI: Record<Severity, string> = {
	critical: "🔴",
	high: "🟠",
	medium: "🟡",
	low: "🔵",
};

const SEVERITY_ORDER: Severity[] = ["critical", "high", "medium", "low"];

function capitalize(s: string): string {
	return s.charAt(0).toUpperCase() + s.slice(1);
}

/** GitHub alert type: colored callout box. Questions are purple; bugs by severity. */
function alertType(f: Finding): string {
	if (f.kind === "question") return "IMPORTANT";
	if (f.severity === "critical" || f.severity === "high") return "CAUTION";
	if (f.severity === "medium") return "WARNING";
	return "NOTE";
}

function severityLabel(f: Finding): string {
	return `${SEVERITY_EMOJI[f.severity]} ${capitalize(f.severity)} · ${f.kind === "bug" ? "Bug" : "Question"}`;
}

/** A code fence longer than any backtick run in `content`, so the content cannot close it. */
function fence(content: string): string {
	const longest = Math.max(0, ...(content.match(/`+/g) ?? []).map((r) => r.length));
	return "`".repeat(Math.max(3, longest + 1));
}

/** Safe hardcoded language tag for a file path (never returns `suggestion` or untrusted text). */
function codeLang(file?: string): string {
	if (!file) return "";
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

/** Inline-code span safe for content containing backticks or line breaks. */
function code(s: string): string {
	const clean = s.replace(/[\r\n]+/g, " ");
	const longest = Math.max(0, ...(clean.match(/`+/g) ?? []).map((r) => r.length));
	const ticks = "`".repeat(longest + 1);
	return longest > 0 ? `${ticks} ${clean} ${ticks}` : `${ticks}${clean}${ticks}`;
}

/**
 * Model-written prose is posted as the bot, and a PR can steer the model.
 * Unconditionally escape every Markdown/HTML syntax character (no exemptions
 * for code spans or fences) and break GitHub autolinks (@mentions, #issue refs,
 * URLs, www. and bare domains) so rendered output cannot contain live mentions,
 * links, images, or raw HTML.
 */
export function neutralizeProse(md: string): string {
	// Simple `code` spans (one backtick each side, no backtick or line break
	// inside) are rebuilt by us; GitHub renders their content as literal text.
	// Everything else, including any stray backtick, is escaped, so the only
	// unescaped backticks in the output are the delimiters of these spans.
	return md
		.split(/(`[^`\r\n]+`)/)
		.map((part, i) => (i % 2 === 1 ? code(part.slice(1, -1)) : escapeProse(part)))
		.join("");
}

function escapeProse(md: string): string {
	return md
		.replace(/[\\`@[\]<>!*_~|#&]/g, (ch) => {
			// GitHub's @mention, mailto:, and #issue linkifiers run after CommonMark
			// unescapes `\@` / `\#`, so insert a zero-width space too.
			if (ch === "@" || ch === "#") return `\\${ch}\u200b`;
			return `\\${ch}`;
		})
		.replace(/\b(https?|ftp|mailto|xmpp):/gi, "$1\\:\u200b")
		.replace(/:\/\//g, "\\:\u200b//")
		.replace(/(?<=[A-Za-z0-9-])\.(?=[A-Za-z0-9-])/g, "\\.\u200b");
}

function neutralizeFinding(f: Finding): Finding {
	return {
		...f,
		title: neutralizeProse(f.title),
		trigger: neutralizeProse(f.trigger),
		consequence: neutralizeProse(f.consequence),
		proof: neutralizeProse(f.proof),
	};
}

/** The assessment's prose is model-written too; its file paths go through `code` and URL encoding. */
function neutralizeAssessment(a: MergeAssessment | undefined): MergeAssessment | undefined {
	if (!a) return undefined;
	const oneLine = (s: string) => neutralizeProse(s.replace(/\s*[\r\n]+\s*/g, " "));
	return {
		...a,
		rationale: neutralizeProse(a.rationale),
		focus: a.focus?.map((f) => ({ ...f, why: oneLine(f.why) })),
		lower_priority: a.lower_priority === undefined ? undefined : oneLine(a.lower_priority),
	};
}

function escapeTableCell(s: string): string {
	// Only escape unescaped pipes (preceded by an even number of backslashes) so
	// already-escaped `\|` from `neutralizeProse` does not turn into `\\|`.
	return s.replace(/((?:^|[^\\])(?:\\\\)*)\|/g, "$1\\|").replace(/\r?\n/g, " ");
}

function formatFindingBody(f: Finding, opts: { suggestion: boolean; footer?: string }): string {
	const title = f.title.replace(/\r?\n+/g, " ");
	const parts = [
		`> [!${alertType(f)}]`,
		`> **${severityLabel(f)}** — ${title}`,
		"",
		`- **Trigger:** ${f.trigger}`,
		`- **Impact:** ${f.consequence}`,
	];
	if (opts.suggestion && f.suggestion !== undefined) {
		const text = f.suggestion.replace(/\n$/, "");
		const fc = fence(text);
		const lang = codeLang(f.locations[0]?.file);
		parts.push("", "**Proposed fix** _(read before applying)_:", "", `${fc}${lang}`, text, fc);
	}
	parts.push("", "<details><summary>Proof</summary>", "", f.proof.trim(), "", "</details>");
	if (f.locations.length > 1) {
		parts.push("", "**Related locations:**", ...f.locations.slice(1).map((l) => `- ${code(formatLocation(l))}`));
	}
	if (opts.footer) parts.push("", opts.footer);
	return parts.join("\n");
}

function formatHygiene(items: HygieneItem[]): string {
	return items
		.map((h) => `- ${h.file ? `${code(`${h.file}${h.line ? `:${h.line}` : ""}`)} ` : ""}**${neutralizeProse(h.check)}**: ${neutralizeProse(h.note)}`)
		.join("\n");
}

function sanitizeOneLine(s: string): string {
	return neutralizeProse(s.replace(/\s+/g, " ").trim());
}

function modelName(result: RunResult): string | undefined {
	const m = result.usage.find((u) => u.model)?.model;
	return m ? shortModelId(m) : undefined;
}

function escapeHtml(s: string): string {
	return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function sortFindings(findings: readonly Finding[]): Finding[] {
	return [...findings].sort(
		(a, b) =>
			SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity) ||
			(a.kind === b.kind ? 0 : a.kind === "bug" ? -1 : 1),
	);
}

function placeInlineComments(
	findings: readonly Finding[],
	diffLines: Map<string, Set<number>>,
	modelTag?: string,
): { comments: InlineReviewComment[]; offDiff: Finding[]; inlineIds: Set<string> } {
	const comments: InlineReviewComment[] = [];
	const offDiff: Finding[] = [];
	const inlineIds = new Set<string>();
	for (const f of findings) {
		const loc = f.locations[0];
		const lines = loc && loc.side !== "base" ? diffLines.get(loc.file) : undefined;
		if (loc && lines && lines.has(loc.line)) {
			const multi = loc.end_line !== undefined && loc.end_line > loc.line;
			const rangeOnDiff = multi && lines.has(loc.end_line!);
			// A suggestion replaces exactly the commented lines, so only attach it when
			// the comment covers the finding's whole range.
			const suggestion = !multi || rangeOnDiff;
			const footer = `<sub>${f.id} · OpenROAD Review${modelTag ? ` · ${modelTag}` : ""}</sub>`;
			const comment: InlineReviewComment = {
				path: loc.file,
				line: rangeOnDiff ? loc.end_line! : loc.line,
				side: "RIGHT",
				body: `${formatFindingBody(f, { suggestion, footer })}\n${REVIEW_MARKER}`,
			};
			if (rangeOnDiff) {
				comment.start_line = loc.line;
				comment.start_side = "RIGHT";
			}
			comments.push(comment);
			inlineIds.add(f.id);
		} else {
			offDiff.push(f);
		}
	}
	return { comments, offDiff, inlineIds };
}

function renderFindingsSection(
	findings: readonly Finding[],
	opts: { stoppedEarly?: boolean; inlineIds?: ReadonlySet<string>; secondaryNote?: string } = {},
): string[] {
	const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
	const bugs = findings.filter((f) => f.kind === "bug").length;
	const questions = findings.filter((f) => f.kind === "question").length;
	if (findings.length === 0 && opts.stoppedEarly) {
		return opts.secondaryNote ? [STOPPED_EARLY_NO_FINDINGS, "", `> [!NOTE]`, `> ${opts.secondaryNote}`] : [STOPPED_EARLY_NO_FINDINGS];
	}
	if (findings.length === 0) {
		return opts.secondaryNote
			? ["> [!NOTE]", `> ${opts.secondaryNote}`]
			: ["> [!TIP]", "> **✅ No correctness findings.**"];
	}
	const inlineCount = opts.inlineIds?.size ?? 0;
	const counts = [bugs ? `**${plural(bugs, "bug")}**` : "", questions ? `**${plural(questions, "question")}**` : ""]
		.filter(Boolean)
		.join(" and ");
	const out = [
		`Found ${counts}${inlineCount ? ` · ${inlineCount} posted inline` : ""}.`,
		"",
		"| | Finding | Location |",
		"|---|---|---|",
	];
	for (const f of sortFindings(findings)) {
		const where = !opts.inlineIds || opts.inlineIds.has(f.id) ? "" : " _(below)_";
		out.push(
			`| ${SEVERITY_EMOJI[f.severity]} | **${f.id}** ${escapeTableCell(f.title)}${f.kind === "question" ? " ❓" : ""} | ${escapeTableCell(code(formatLocation(f.locations[0]!)))}${where} |`,
		);
	}
	return out;
}

function renderCollapsibleModelReview(
	mr: ModelReview,
	blobUrl: string,
	opts: { compact?: boolean; omitted?: boolean } = {},
): string {
	const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
	const shortId = shortModelId(mr.model);
	const displayName = modelDisplayName(mr.model);
	const findings = sortFindings(mr.findings.map(neutralizeFinding));
	const bugs = findings.filter((f) => f.kind === "bug").length;
	const questions = findings.filter((f) => f.kind === "question").length;
	const flagged = mr.hygiene.filter((h) => h.status === "flag");

	let summaryStatus: string;
	if (mr.error && !mr.merge_assessment) {
		summaryStatus = "Review did not complete";
	} else {
		const assessLabel = mr.merge_assessment
			? `${mr.merge_assessment.verdict} (risk: ${mr.merge_assessment.risk})`
			: "no assessment";
		const countLabel =
			findings.length === 0
				? mr.stopped_early
					? "no findings so far"
					: "no findings"
				: [bugs ? plural(bugs, "bug") : "", questions ? plural(questions, "question") : ""]
						.filter(Boolean)
						.join(", ");
		summaryStatus = `${assessLabel} · ${countLabel}${mr.stopped_early ? " · stopped early" : ""}`;
	}

	const inner: string[] = [];
	if (opts.omitted) {
		inner.push("_(Report omitted to stay within GitHub's PR comment size limit; see the run artifact for the full report.)_");
	} else if (mr.error && !mr.merge_assessment) {
		inner.push("> [!WARNING]", `> **Review did not complete.** ${sanitizeOneLine(mr.error)}`);
	} else {
		if (mr.error) {
			inner.push("> [!WARNING]", `> **Stage error.** ${sanitizeOneLine(mr.error)}`, "");
		}
		if (mr.stopped_early) {
			inner.push("> [!WARNING]", `> **Review stopped early.** ${STOPPED_EARLY_NOTICE}`, "");
		}
		inner.push(
			formatMergeAssessment(neutralizeAssessment(mr.merge_assessment), {
				blobUrl,
				code,
				model: shortId,
			}),
			"",
			...renderFindingsSection(findings, { stoppedEarly: mr.stopped_early }),
		);
		for (const f of findings) {
			if (opts.compact) {
				const title = f.title.replace(/\r?\n+/g, " ");
				inner.push(
					"",
					`#### ${f.id} · ${code(formatLocation(f.locations[0]!))}`,
					"",
					`> [!${alertType(f)}]`,
					`> **${severityLabel(f)}** — ${title}`,
					"",
					`- **Trigger:** ${f.trigger}`,
					`- **Impact:** ${f.consequence}`,
				);
			} else {
				inner.push("", `#### ${f.id} · ${code(formatLocation(f.locations[0]!))}`, "", formatFindingBody(f, { suggestion: f.suggestion !== undefined }));
			}
		}
		if (flagged.length > 0) {
			inner.push(
				"",
				`<details><summary>🧹 ${plural(flagged.length, "hygiene flag")}</summary>`,
				"",
				formatHygiene(flagged),
				"",
				"</details>",
			);
		}
		if (mr.labels?.length) {
			inner.push("", `**Suggested labels:** ${mr.labels.map((l) => code(l)).join(", ")}`);
		}
	}

	return [
		"<details>",
		`<summary>${escapeHtml(displayName)} — ${escapeHtml(summaryStatus)}</summary>`,
		"",
		inner.join("\n").trim(),
		"",
		"</details>",
	].join("\n");
}

function closeOpenDetails(slice: string): string {
	// Generated details tags always start a line; model prose is neutralized or inline.
	const opens = (slice.match(/^<details(?:\b[^>]*)?>/gm) ?? []).length;
	const closes = (slice.match(/^<\/details>$/gm) ?? []).length;
	const unclosed = Math.max(0, opens - closes);
	return unclosed > 0 ? `${slice}${"\n</details>".repeat(unclosed)}` : slice;
}

function capBodyPreservingFooter(content: string, footer: string): string {
	const combine = (body: string) => (body ? `${body}\n\n${footer}` : footer);
	const full = combine(content);
	if (full.length <= MAX_REVIEW_BODY_CHARS) return full;
	const notice = "\n\n_(Truncated to stay within GitHub's PR comment size limit; see the run artifact for full details.)_";
	const openCount = (content.match(/<details\b[^>]*>/gi) ?? []).length;
	const closeReserve = openCount * "\n</details>".length;
	const maxContent = Math.max(0, MAX_REVIEW_BODY_CHARS - footer.length - notice.length - closeReserve - 2);
	const clipped = closeOpenDetails(content.slice(0, maxContent).trimEnd());
	return combine(`${clipped}${notice}`.trim());
}

function fitMultiModelBody(prefix: string, others: readonly ModelReview[], blobUrl: string, footer: string): string {
	const joinAll = (blocks: readonly string[]) => [prefix, ...blocks, footer].filter(Boolean).join("\n\n").trim();
	const full = joinAll(others.map((mr) => renderCollapsibleModelReview(mr, blobUrl)));
	if (full.length <= MAX_REVIEW_BODY_CHARS) return full;

	const compacted = joinAll(others.map((mr) => renderCollapsibleModelReview(mr, blobUrl, { compact: true })));
	if (compacted.length <= MAX_REVIEW_BODY_CHARS) return compacted;

	const blocks = others.map((mr) => renderCollapsibleModelReview(mr, blobUrl, { compact: true }));
	for (let i = blocks.length - 1; i >= 0; i--) {
		blocks[i] = renderCollapsibleModelReview(others[i]!, blobUrl, { omitted: true });
		const candidate = joinAll(blocks);
		if (candidate.length <= MAX_REVIEW_BODY_CHARS) return candidate;
	}
	const omittedSuffix = others.map((mr) => renderCollapsibleModelReview(mr, blobUrl, { omitted: true })).join("\n\n");
	const withSuffixFooter = omittedSuffix ? `${omittedSuffix}\n\n${footer}` : footer;
	if (withSuffixFooter.length < MAX_REVIEW_BODY_CHARS - 200) {
		return capBodyPreservingFooter(prefix, withSuffixFooter);
	}
	return capBodyPreservingFooter(prefix, footer);
}

function buildMultiModelReviewPayload(
	result: RunResult,
	diff: string,
	opts: { inline?: boolean } = {},
): PullRequestReviewPayload {
	const reviews = result.reviews!;
	const primary = primaryModelReview(reviews);
	const primaryCompleted = !primary.error || Boolean(primary.merge_assessment);
	const others = reviews.slice(1);
	const primaryShort = shortModelId(primary.model);
	const blobUrl = `https://github.com/${result.target.repo}/blob/${result.target.head}`;
	const diffLines = opts.inline === false ? new Map<string, Set<number>>() : parseDiffHeadLines(diff);
	const primaryFindings = primaryCompleted ? primary.findings.map(neutralizeFinding) : [];
	const { comments, offDiff, inlineIds } = primaryCompleted
		? placeInlineComments(primaryFindings, diffLines, primaryShort)
		: { comments: [], offDiff: [], inlineIds: new Set<string>() };

	const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
	const failed = reviews.filter((r) => r.error);
	const primaryFlagged = primary.hygiene.filter((h) => h.status === "flag");
	const primaryLabels = primaryCompleted ? (primary.labels ?? result.labels) : undefined;
	const hasAnyLabels = reviews.some((r) => r.labels !== undefined) || Boolean(result.labels);
	const secondaryFindingCount = others.reduce((n, mr) => n + mr.findings.length, 0);

	const parts: string[] = ["## OpenROAD Review", ""];
	if (primary.stopped_early) {
		parts.push("> [!WARNING]", `> **Review stopped early.** ${STOPPED_EARLY_NOTICE}`, "");
	}
	if (!primaryCompleted) {
		const detail = primary.error ? ` ${sanitizeOneLine(primary.error)}` : "";
		parts.push(
			"> [!WARNING]",
			`> **Primary model (${neutralizeProse(modelDisplayName(primary.model))}) did not complete.**${detail} Inline comments and label suggestions were withheld; see collapsed secondary reports below.`,
			"",
		);
	}
	const secondaryFailed = failed.filter((r) => r !== primary);
	if (secondaryFailed.length > 0) {
		const notes = secondaryFailed.map((r) => `${neutralizeProse(modelDisplayName(r.model))}: ${sanitizeOneLine(r.error!)}`).join("; ");
		parts.push("> [!WARNING]", `> **Incomplete secondary model run(s).** ${notes}`, "");
	}

	const topAssessment = effectivePrimaryAssessment(primary, result.merge_assessment);
	parts.push(formatMergeAssessment(neutralizeAssessment(topAssessment), { blobUrl, code }), "");
	if (primaryCompleted) {
		const secondaryNote =
			primaryFindings.length === 0 && secondaryFindingCount > 0
				? `**No correctness findings from ${neutralizeProse(modelDisplayName(primary.model))};** secondary model(s) reported ${plural(secondaryFindingCount, "finding")} in the collapsed reports below.`
				: undefined;
		parts.push(...renderFindingsSection(primaryFindings, { stoppedEarly: primary.stopped_early, inlineIds, secondaryNote }));
		if (offDiff.length > 0) {
			parts.push("", "### Outside the diff", "");
			for (const f of offDiff) {
				parts.push(`#### ${f.id} · ${code(formatLocation(f.locations[0]!))}`, "", formatFindingBody(f, { suggestion: false }), "");
			}
		}
		if (primaryFlagged.length > 0) {
			parts.push(
				"",
				`<details><summary>🧹 ${plural(primaryFlagged.length, "hygiene flag")}</summary>`,
				"",
				formatHygiene(primaryFlagged),
				"",
				"</details>",
			);
		}
		if (primaryLabels?.length) {
			parts.push("", `**Suggested labels:** ${primaryLabels.map((l) => code(l)).join(", ")}`);
		}
	}

	const tableHeader = hasAnyLabels
		? "| Model | Merge assessment | Findings | Labels | Time |"
		: "| Model | Merge assessment | Findings | Time |";
	const tableSep = hasAnyLabels ? "|---|---|---|---|---|" : "|---|---|---|---|";
	const tableLines: string[] = [tableHeader, tableSep];
	for (const mr of reviews) {
		const u = result.usage.find((x) => x.stage === mr.stage);
		const label = escapeTableCell(neutralizeProse(modelDisplayName(mr.model)));
		const assess =
			mr.error && !mr.merge_assessment
				? "✗ failed"
				: mr.merge_assessment
					? `${mr.merge_assessment.verdict} (${mr.merge_assessment.risk})${mr.stopped_early ? " · stopped early" : ""}`
					: "none";
		const bugs = mr.findings.filter((f) => f.kind === "bug").length;
		const questions = mr.findings.filter((f) => f.kind === "question").length;
		const findingsCell =
			mr.error && !mr.merge_assessment
				? "—"
				: mr.findings.length === 0
					? mr.stopped_early
						? "0 (incomplete)"
						: "✅ 0"
					: [bugs ? plural(bugs, "bug") : "", questions ? plural(questions, "question") : ""]
							.filter(Boolean)
							.join(", ");
		const labelsCell = mr.labels?.length ? mr.labels.map((l) => escapeTableCell(code(l))).join(", ") : "—";
		const timeCell = u ? `${u.seconds}s` : "—";
		tableLines.push(
			hasAnyLabels
				? `| ${label} | ${escapeTableCell(assess)} | ${escapeTableCell(findingsCell)} | ${labelsCell} | ${timeCell} |`
				: `| ${label} | ${escapeTableCell(assess)} | ${escapeTableCell(findingsCell)} | ${timeCell} |`,
		);
	}

	parts.push(
		"",
		"<details>",
		"<summary>Model comparison</summary>",
		"",
		...tableLines,
		"",
		"</details>",
	);

	const meta = [
		`openroad-review ${result.tool_version}`,
		primaryShort,
		result.engine,
		result.tools_mode,
		result.profile ? `profile ${result.profile}` : undefined,
	].filter(Boolean);
	const footer = [`<sub>${meta.join(" · ")}</sub>`, REVIEW_MARKER].join("\n");

	return {
		commit_id: result.target.head,
		event: "COMMENT",
		body: fitMultiModelBody(parts.join("\n").trim(), others, blobUrl, footer),
		comments,
	};
}

export function buildReviewPayload(
	result: RunResult,
	diff: string,
	opts: { inline?: boolean } = {},
): PullRequestReviewPayload {
	if (result.reviews && result.reviews.length > 1) {
		return buildMultiModelReviewPayload(result, diff, opts);
	}
	const diffLines = opts.inline === false ? new Map<string, Set<number>>() : parseDiffHeadLines(diff);
	const findings = result.findings.map(neutralizeFinding);
	const model = modelName(result);
	const { comments, offDiff, inlineIds } = placeInlineComments(findings, diffLines, model);

	const flagged = result.hygiene.filter((h) => h.status === "flag");
	const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

	const summaryParts: string[] = [
		"## OpenROAD Review",
		"",
		...(result.stopped_early ? ["> [!WARNING]", `> **Review stopped early.** ${STOPPED_EARLY_NOTICE}`, ""] : []),
		formatMergeAssessment(neutralizeAssessment(result.merge_assessment), {
			blobUrl: `https://github.com/${result.target.repo}/blob/${result.target.head}`,
			code,
		}),
		"",
		...renderFindingsSection(findings, { stoppedEarly: result.stopped_early, inlineIds }),
	];

	if (offDiff.length > 0) {
		summaryParts.push("", "### Outside the diff", "");
		for (const f of offDiff) {
			summaryParts.push(`#### ${f.id} · ${code(formatLocation(f.locations[0]!))}`, "", formatFindingBody(f, { suggestion: false }), "");
		}
	}

	if (flagged.length > 0) {
		summaryParts.push(
			"",
			`<details><summary>🧹 ${plural(flagged.length, "hygiene flag")}</summary>`,
			"",
			formatHygiene(flagged),
			"",
			"</details>",
		);
	}

	if (result.labels?.length) {
		summaryParts.push("", `**Suggested labels:** ${result.labels.map((l) => code(l)).join(", ")}`);
	}

	const meta = [
		`openroad-review ${result.tool_version}`,
		model,
		result.engine,
		result.tools_mode,
		result.profile ? `profile ${result.profile}` : undefined,
	].filter(Boolean);
	const footer = [`<sub>${meta.join(" · ")}</sub>`, REVIEW_MARKER].join("\n");

	return {
		commit_id: result.target.head,
		event: "COMMENT",
		body: capBodyPreservingFooter(summaryParts.join("\n").trim(), footer),
		comments,
	};
}

export interface PostedPullRequestReview {
	id?: number;
	nodeId?: string;
	url?: string;
	inlineCount: number;
}

export class PostReviewError extends Error {
	constructor(
		message: string,
		readonly detail: string,
	) {
		super(message);
	}

	/** GitHub rejected the payload (HTTP 422), e.g. an unplaceable or oversized inline comment. */
	get unprocessable(): boolean {
		return /HTTP 422|Unprocessable Entity/.test(this.detail);
	}
}

export interface GhApiRunOptions {
	stdin?: string;
	timeoutMs?: number;
}

export type GhApiRunner = (
	args: string[],
	opts?: GhApiRunOptions,
) => Promise<{ stdout: string; stderr: string; code: number }>;

async function defaultGhApiRunner(
	args: string[],
	opts: GhApiRunOptions = {},
): Promise<{ stdout: string; stderr: string; code: number }> {
	const proc = Bun.spawn(["gh", "api", ...args], {
		...(opts.stdin !== undefined ? { stdin: new Blob([opts.stdin]) } : {}),
		stdout: "pipe",
		stderr: "pipe",
	});
	let timedOut = false;
	const timer =
		opts.timeoutMs !== undefined && opts.timeoutMs > 0
			? setTimeout(() => {
					timedOut = true;
					try {
						proc.kill();
					} catch {
						// process already exited
					}
				}, opts.timeoutMs)
			: undefined;
	try {
		const [stdout, stderr, code] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		if (timedOut) {
			return { stdout, stderr: stderr || `timed out after ${opts.timeoutMs}ms`, code: 124 };
		}
		return { stdout, stderr, code };
	} finally {
		if (timer) clearTimeout(timer);
	}
}

/** Posts the review payload to GitHub via `gh api` (no shell). */
export async function postPullRequestReview(
	repo: string,
	pr: number,
	payload: PullRequestReviewPayload,
	runGh: GhApiRunner = defaultGhApiRunner,
): Promise<PostedPullRequestReview> {
	const { stdout, stderr, code } = await runGh(
		[`repos/${repo}/pulls/${pr}/reviews`, "--method", "POST", "--input", "-"],
		{ stdin: JSON.stringify(payload) },
	);
	if (code !== 0) {
		// gh prints the status line on stderr and GitHub's error body (the reason)
		// on stdout; keep both.
		const detail = [stderr.trim(), stdout.trim()].filter(Boolean).join(" ");
		throw new PostReviewError(`gh api repos/${repo}/pulls/${pr}/reviews failed (exit ${code}): ${detail}`, detail);
	}
	let id: number | undefined;
	let nodeId: string | undefined;
	let url: string | undefined;
	try {
		const parsed = JSON.parse(stdout) as { id?: number; node_id?: string; html_url?: string };
		if (typeof parsed.id === "number") id = parsed.id;
		if (typeof parsed.node_id === "string") nodeId = parsed.node_id;
		if (typeof parsed.html_url === "string") url = parsed.html_url;
	} catch {
		// ignore non-JSON output
	}
	return { id, nodeId, url, inlineCount: payload.comments.length };
}

/** Atomically writes `posted.json` so a kill during optional labeling never loses the receipt. */
export function writePostedReceipt(path: string, posted: PostedPullRequestReview, labels?: string[]): void {
	const receipt = {
		review_id: posted.id,
		node_id: posted.nodeId,
		url: posted.url,
		inline_count: posted.inlineCount,
		...(labels !== undefined ? { labels } : {}),
	};
	writeFileSync(`${path}.tmp`, `${JSON.stringify(receipt, null, 2)}\n`);
	renameSync(`${path}.tmp`, path);
}

export interface AppliedLabelsResult {
	applied: string[];
	missing: string[];
}

/**
 * Intersects requested labels with existing repository labels (case-insensitively),
 * returning canonical repository label names to apply and any names not found.
 */
export function filterExistingRepoLabels(
	labels: readonly string[],
	repoLabels: readonly string[],
): AppliedLabelsResult {
	const { valid, invalid } = matchLabelAllowlist(labels, repoLabels);
	return { applied: valid, missing: invalid };
}

/** Lists existing label names in a GitHub repository via `gh api` (no shell). */
export async function fetchRepositoryLabels(
	repo: string,
	opts: { runGh?: GhApiRunner; timeoutMs?: number } = {},
): Promise<string[]> {
	const runGh = opts.runGh ?? defaultGhApiRunner;
	const { stdout, stderr, code } = await runGh(
		["--paginate", "--slurp", `repos/${repo}/labels?per_page=100`],
		{ timeoutMs: opts.timeoutMs },
	);
	if (code !== 0) {
		const detail = [stderr.trim(), stdout.trim()].filter(Boolean).join(" ");
		throw new Error(`gh api repos/${repo}/labels failed (exit ${code}): ${detail}`);
	}
	const pages = JSON.parse(stdout) as Array<Array<{ name?: unknown }>>;
	const names: string[] = [];
	for (const page of pages) {
		if (!Array.isArray(page)) continue;
		for (const item of page) {
			if (typeof item?.name === "string" && item.name) names.push(item.name);
		}
	}
	return names;
}

/**
 * Adds labels to a pull request via `gh api` (additive only; never removes
 * existing labels and never creates labels that do not already exist in `repo`).
 */
export async function addPullRequestLabels(
	repo: string,
	pr: number,
	labels: readonly string[],
	opts: { runGh?: GhApiRunner; timeoutMs?: number } = {},
): Promise<AppliedLabelsResult> {
	if (labels.length === 0) return { applied: [], missing: [] };
	const runGh = opts.runGh ?? defaultGhApiRunner;
	const startedAt = Date.now();
	const remainingMs = () => {
		if (opts.timeoutMs === undefined) return undefined;
		return Math.max(1, opts.timeoutMs - (Date.now() - startedAt));
	};
	const repoLabels = await fetchRepositoryLabels(repo, { runGh, timeoutMs: remainingMs() });
	const filtered = filterExistingRepoLabels(labels, repoLabels);
	if (filtered.applied.length === 0) return filtered;

	const postTimeout = remainingMs();
	if (opts.timeoutMs !== undefined && Date.now() - startedAt >= opts.timeoutMs) {
		throw new Error(`gh api repos/${repo}/issues/${pr}/labels timed out after ${opts.timeoutMs}ms`);
	}
	const { stdout, stderr, code } = await runGh(
		[`repos/${repo}/issues/${pr}/labels`, "--method", "POST", "--input", "-"],
		{ stdin: JSON.stringify({ labels: filtered.applied }), timeoutMs: postTimeout },
	);
	if (code !== 0) {
		const detail = [stderr.trim(), stdout.trim()].filter(Boolean).join(" ");
		throw new Error(`gh api repos/${repo}/issues/${pr}/labels failed (exit ${code}): ${detail}`);
	}
	return filtered;
}
