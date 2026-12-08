/**
 * Posts a review to a GitHub pull request when `--post` is explicitly passed.
 * Always submits `event: "COMMENT"` (never `APPROVE` or `REQUEST_CHANGES`).
 * Findings whose primary location lands on a diff line become inline review
 * comments; off-diff findings and flagged hygiene items go in the review body.
 */
import type { Finding, HygieneItem, Location, RunResult } from "../core/schema.ts";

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

/**
 * Parses a unified diff and returns, for each head-side file path, the set of
 * 1-based line numbers present in diff hunks (context or added lines).
 * GitHub's PR review API only accepts inline comments on lines inside a hunk.
 */
export function parseDiffHeadLines(diff: string): Map<string, Set<number>> {
	const map = new Map<string, Set<number>>();
	let currentFile: string | undefined;
	let headLine = 0;
	let inHunk = false;

	for (const line of diff.split("\n")) {
		if (line.startsWith("diff --git ")) {
			currentFile = undefined;
			inHunk = false;
			continue;
		}
		if (line.startsWith("+++ ")) {
			const raw = line.slice(4).trim();
			if (raw === "/dev/null") {
				currentFile = undefined;
			} else {
				currentFile = raw.startsWith("b/") ? raw.slice(2) : raw;
				if (!map.has(currentFile)) map.set(currentFile, new Set());
			}
			continue;
		}
		const hunk = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
		if (hunk && currentFile) {
			headLine = Number(hunk[1]);
			inHunk = true;
			continue;
		}
		if (!inHunk || !currentFile) continue;
		if (line.startsWith("+") || line.startsWith(" ")) {
			map.get(currentFile)!.add(headLine);
			headLine++;
		} else if (line.startsWith("-")) {
			// Removed line only advances base line counter, not head line.
		} else if (line.startsWith("\\")) {
			// "\ No newline at end of file" — does not advance line numbers.
		} else {
			inHunk = false;
		}
	}
	return map;
}

function formatLocation(loc: Location): string {
	const range = loc.end_line && loc.end_line !== loc.line ? `${loc.line}-${loc.end_line}` : `${loc.line}`;
	return `${loc.file}:${range}${loc.side === "base" ? " (base)" : ""}`;
}

function formatInlineBody(f: Finding): string {
	const parts = [
		`**${f.id} [${f.kind} / ${f.severity}]: ${f.title}**`,
		"",
		`- **Trigger:** ${f.trigger}`,
		`- **Consequence:** ${f.consequence}`,
		"",
		f.proof.trim(),
	];
	if (f.locations.length > 1) {
		parts.push("", "Related locations:", ...f.locations.slice(1).map((l) => `- \`${formatLocation(l)}\``));
	}
	parts.push("", REVIEW_MARKER);
	return parts.join("\n");
}

function formatSummaryFinding(f: Finding): string {
	const loc = f.locations[0]!;
	return [
		`### ${f.id}. \`${formatLocation(loc)}\`: ${f.kind} [${f.severity}]: ${f.title}`,
		"",
		`- **Trigger:** ${f.trigger}`,
		`- **Consequence:** ${f.consequence}`,
		"",
		f.proof.trim(),
	].join("\n");
}

function formatHygiene(items: HygieneItem[]): string {
	return items
		.map((h) => `- ${h.file ? `\`${h.file}${h.line ? `:${h.line}` : ""}\` ` : ""}**${h.check}**: ${h.note}`)
		.join("\n");
}

export function buildReviewPayload(result: RunResult, diff: string): PullRequestReviewPayload {
	const diffLines = parseDiffHeadLines(diff);
	const comments: InlineReviewComment[] = [];
	const offDiff: Finding[] = [];

	for (const f of result.findings) {
		const loc = f.locations[0];
		const lines = loc && loc.side !== "base" ? diffLines.get(loc.file) : undefined;
		if (loc && lines && lines.has(loc.line)) {
			const comment: InlineReviewComment = {
				path: loc.file,
				line: loc.end_line && loc.end_line > loc.line && lines.has(loc.end_line) ? loc.end_line : loc.line,
				side: "RIGHT",
				body: formatInlineBody(f),
			};
			if (loc.end_line && loc.end_line > loc.line && lines.has(loc.end_line)) {
				comment.start_line = loc.line;
				comment.start_side = "RIGHT";
			}
			comments.push(comment);
		} else {
			offDiff.push(f);
		}
	}

	const bugs = result.findings.filter((f) => f.kind === "bug").length;
	const questions = result.findings.filter((f) => f.kind === "question").length;
	const flagged = result.hygiene.filter((h) => h.status === "flag");

	const summaryParts: string[] = [
		"## Automated AI Code Review",
		"",
		bugs > 0
			? `Found **${bugs} bug(s)**${questions ? ` and **${questions} question(s)**` : ""}${comments.length ? ` (${comments.length} posted inline)` : ""}.`
			: questions > 0
				? `No proven bugs; **${questions} question(s)** for the author${comments.length ? ` (${comments.length} posted inline)` : ""}.`
				: "No correctness findings.",
	];

	if (offDiff.length > 0) {
		summaryParts.push("", "### Findings outside the diff", "");
		for (const f of offDiff) summaryParts.push(formatSummaryFinding(f), "");
	}

	if (flagged.length > 0) {
		summaryParts.push("", "### Hygiene flags", "", formatHygiene(flagged));
	}

	summaryParts.push(
		"",
		`<sub>openroad-review ${result.tool_version} (${result.engine}, ${result.tools_mode}${result.profile ? `, profile ${result.profile}` : ""})</sub>`,
		REVIEW_MARKER,
	);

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

/** Posts the review payload to GitHub via `gh api` (no shell). */
export async function postPullRequestReview(
	repo: string,
	pr: number,
	payload: PullRequestReviewPayload,
): Promise<PostedPullRequestReview> {
	const proc = Bun.spawn(
		["gh", "api", `repos/${repo}/pulls/${pr}/reviews`, "--method", "POST", "--input", "-"],
		{
			stdin: new Blob([JSON.stringify(payload)]),
			stdout: "pipe",
			stderr: "pipe",
		},
	);
	const [stdout, stderr, code] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	if (code !== 0) {
		throw new Error(`gh api repos/${repo}/pulls/${pr}/reviews failed (exit ${code}): ${stderr.trim() || stdout.trim()}`);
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
