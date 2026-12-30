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
	type Finding,
	formatMergeAssessment,
	type HygieneItem,
	type Location,
	type MergeAssessment,
	type RunResult,
	type Severity,
	STOPPED_EARLY_NO_FINDINGS,
	STOPPED_EARLY_NOTICE,
} from "../core/schema.ts";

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

function modelName(result: RunResult): string | undefined {
	const m = result.usage.find((u) => u.model)?.model;
	return m ? (m.split("/").pop() ?? m) : undefined;
}

export function buildReviewPayload(
	result: RunResult,
	diff: string,
	opts: { inline?: boolean } = {},
): PullRequestReviewPayload {
	const diffLines = opts.inline === false ? new Map<string, Set<number>>() : parseDiffHeadLines(diff);
	const comments: InlineReviewComment[] = [];
	const offDiff: Finding[] = [];
	const inlineIds = new Set<string>();
	const findings = result.findings.map(neutralizeFinding);
	const model = modelName(result);

	for (const f of findings) {
		const loc = f.locations[0];
		const lines = loc && loc.side !== "base" ? diffLines.get(loc.file) : undefined;
		if (loc && lines && lines.has(loc.line)) {
			const multi = loc.end_line !== undefined && loc.end_line > loc.line;
			const rangeOnDiff = multi && lines.has(loc.end_line!);
			// A suggestion replaces exactly the commented lines, so only attach it when
			// the comment covers the finding's whole range.
			const suggestion = !multi || rangeOnDiff;
			const footer = `<sub>${f.id} · OpenROAD Review${model ? ` · ${model}` : ""}</sub>`;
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

	const bugs = findings.filter((f) => f.kind === "bug").length;
	const questions = findings.filter((f) => f.kind === "question").length;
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
	];
	if (findings.length === 0 && result.stopped_early) {
		summaryParts.push(STOPPED_EARLY_NO_FINDINGS);
	} else if (findings.length === 0) {
		summaryParts.push("> [!TIP]", "> **✅ No correctness findings.**");
	} else {
		const counts = [bugs ? `**${plural(bugs, "bug")}**` : "", questions ? `**${plural(questions, "question")}**` : ""]
			.filter(Boolean)
			.join(" and ");
		summaryParts.push(
			`Found ${counts}${comments.length ? ` · ${comments.length} posted inline` : ""}.`,
			"",
			"| | Finding | Location |",
			"|---|---|---|",
		);
		const sorted = [...findings].sort(
			(a, b) =>
				SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity) ||
				(a.kind === b.kind ? 0 : a.kind === "bug" ? -1 : 1),
		);
		for (const f of sorted) {
			const where = inlineIds.has(f.id) ? "" : " _(below)_";
			summaryParts.push(
				`| ${SEVERITY_EMOJI[f.severity]} | **${f.id}** ${escapeTableCell(f.title)}${f.kind === "question" ? " ❓" : ""} | ${escapeTableCell(code(formatLocation(f.locations[0]!)))}${where} |`,
			);
		}
	}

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

	const meta = [
		`openroad-review ${result.tool_version}`,
		model,
		result.engine,
		result.tools_mode,
		result.profile ? `profile ${result.profile}` : undefined,
	].filter(Boolean);
	summaryParts.push("", `<sub>${meta.join(" · ")}</sub>`, REVIEW_MARKER);

	return {
		commit_id: result.target.head,
		event: "COMMENT",
		body: summaryParts.join("\n").trim(),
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

	/** GitHub rejected the payload (HTTP 422), e.g. an inline comment it cannot place. */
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
