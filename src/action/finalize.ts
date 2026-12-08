/**
 * Finalize step for the OpenROAD-review GitHub Action: completes the neutral
 * check run, adds a completion reaction to the triggering comment, and
 * minimizes earlier bot reviews as OUTDATED after a successful post.
 * Every sub-step failure is logged as a warning; finalize always exits 0.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { RunResult } from "../core/schema.ts";
import { REVIEW_MARKER } from "../source/github-post.ts";
import {
	type ActionsLogger,
	defaultLogger,
	type FetchFn,
	GitHubClient,
	type ReviewNode,
} from "./github.ts";

export interface PostedReviewInfo {
	review_id?: number;
	node_id?: string;
	url?: string;
	inline_count?: number;
}

export interface RunFinalizeOptions {
	env?: Record<string, string | undefined>;
	fetchFn?: FetchFn;
	logger?: ActionsLogger;
	now?: () => Date;
}

export interface FinalizeSummary {
	runDir?: string;
	checkRunUpdated: boolean;
	reactionAdded?: "rocket" | "confused";
	minimizedIds: string[];
}

function parsePositiveInt(raw: string | undefined): number | undefined {
	if (!raw) return undefined;
	const trimmed = raw.trim();
	if (!/^\d+$/.test(trimmed)) return undefined;
	const n = Number(trimmed);
	return Number.isSafeInteger(n) && n > 0 ? n : undefined;
}

/**
 * Finds the most recent run directory under `<home>/runs` (layout created by
 * `runDirFor` / `writeRun`: `<home>/runs/pr-<N>/<head12>-<stamp>/findings.json`).
 */
export function findLatestRunDir(homeDir: string | undefined, prNumber?: number): string | undefined {
	if (!homeDir) return undefined;
	const runsRoot = join(homeDir, "runs");
	if (!existsSync(runsRoot)) return undefined;

	const searchRoots: string[] = [];
	if (prNumber !== undefined) {
		const prRoot = join(runsRoot, `pr-${prNumber}`);
		if (existsSync(prRoot)) searchRoots.push(prRoot);
	}
	if (searchRoots.length === 0) {
		try {
			for (const entry of readdirSync(runsRoot, { withFileTypes: true })) {
				if (entry.isDirectory()) searchRoots.push(join(runsRoot, entry.name));
			}
		} catch {
			return undefined;
		}
	}

	const candidates: Array<{ dir: string; mtimeMs: number; name: string }> = [];
	for (const root of searchRoots) {
		try {
			for (const entry of readdirSync(root, { withFileTypes: true })) {
				if (!entry.isDirectory()) continue;
				const dir = join(root, entry.name);
				const findingsPath = join(dir, "findings.json");
				const postedPath = join(dir, "posted.json");
				const probe = existsSync(findingsPath) ? findingsPath : existsSync(postedPath) ? postedPath : undefined;
				if (!probe) continue;
				candidates.push({ dir, mtimeMs: statSync(probe).mtimeMs, name: entry.name });
			}
		} catch {
			// ignore unreadable subdirectory
		}
	}

	if (candidates.length === 0) return undefined;
	candidates.sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
	return candidates[0]?.dir;
}

function readJsonFile<T>(filePath: string): T | undefined {
	if (!existsSync(filePath)) return undefined;
	try {
		return JSON.parse(readFileSync(filePath, "utf8")) as T;
	} catch {
		return undefined;
	}
}

export function formatCheckRunTitle(outcome: string, result?: RunResult): string {
	if (outcome !== "success" || !result) {
		return "Review did not complete";
	}
	const bugs = result.findings.filter((f) => f.kind === "bug").length;
	const questions = result.findings.filter((f) => f.kind === "question").length;
	if (bugs === 0 && questions === 0) {
		return "No correctness findings";
	}
	const parts: string[] = [];
	if (bugs > 0) parts.push(`${bugs} ${bugs === 1 ? "bug" : "bugs"}`);
	if (questions > 0) parts.push(`${questions} ${questions === 1 ? "question" : "questions"}`);
	return parts.join(", ");
}

export function formatCheckRunSummary(
	outcome: string,
	result?: RunResult,
	posted?: PostedReviewInfo,
): string {
	if (outcome !== "success" || !result) {
		const lines = [`Review did not complete (outcome: \`${outcome || "unknown"}\`).`];
		const errors = result?.usage.filter((u) => u.error).map((u) => `- \`${u.stage}\`: ${u.error}`) ?? [];
		if (errors.length > 0) lines.push("", ...errors);
		if (posted?.url) lines.push("", `- **Review:** [View posted review](${posted.url})`);
		return lines.join("\n");
	}

	const bugs = result.findings.filter((f) => f.kind === "bug").length;
	const questions = result.findings.filter((f) => f.kind === "question").length;
	const hygieneFlags = result.hygiene.filter((h) => h.status === "flag").length;
	const model = result.usage[0]?.model;

	const lines: string[] = [
		`- **Findings:** ${bugs} ${bugs === 1 ? "bug" : "bugs"}, ${questions} ${questions === 1 ? "question" : "questions"}${hygieneFlags > 0 ? `, ${hygieneFlags} hygiene ${hygieneFlags === 1 ? "flag" : "flags"}` : ""}`,
	];
	if (model) lines.push(`- **Model:** \`${model}\``);
	lines.push(`- **Cost:** $${result.totals.cost_usd.toFixed(2)} (${Math.round(result.totals.seconds)}s)`);
	if (posted?.url) {
		const inlineSuffix =
			typeof posted.inline_count === "number"
				? ` (${posted.inline_count} inline ${posted.inline_count === 1 ? "comment" : "comments"})`
				: "";
		lines.push(`- **Review:** [View posted review](${posted.url})${inlineSuffix}`);
	}
	return lines.join("\n");
}

/**
 * Selects node IDs of earlier bot PullRequestReviews and their review comments
 * that the bot itself wrote (anyone can paste the marker), carry
 * `REVIEW_MARKER`, are not already minimized, and do not belong to the review
 * posted in the current run.
 */
export function selectOutdatedBotNodeIds(
	reviews: ReviewNode[],
	currentReview?: { reviewId?: number; nodeId?: string },
): string[] {
	const ids: string[] = [];
	for (const review of reviews) {
		const isCurrent =
			(currentReview?.nodeId !== undefined && review.id === currentReview.nodeId) ||
			(currentReview?.reviewId !== undefined &&
				review.databaseId !== undefined &&
				review.databaseId !== null &&
				review.databaseId === currentReview.reviewId);
		if (isCurrent) continue;

		if (review.viewerDidAuthor && !review.isMinimized && review.body.includes(REVIEW_MARKER)) {
			ids.push(review.id);
		}
		for (const comment of review.comments) {
			if (comment.viewerDidAuthor && !comment.isMinimized && comment.body.includes(REVIEW_MARKER)) {
				ids.push(comment.id);
			}
		}
	}
	return ids;
}

export async function runFinalize(opts: RunFinalizeOptions = {}): Promise<FinalizeSummary> {
	const env = opts.env ?? process.env;
	const logger = opts.logger ?? defaultLogger;
	const now = opts.now ?? (() => new Date());
	const gh = GitHubClient.fromEnv(env, opts.fetchFn);

	const repo = env.GITHUB_REPOSITORY ?? "";
	const outcome = (env.REVIEW_OUTCOME ?? "").trim().toLowerCase();
	const post = (env.INPUT_POST ?? "false").trim().toLowerCase() === "true";
	const prNumber = parsePositiveInt(env.PR_NUMBER);
	const commentId = parsePositiveInt(env.COMMENT_ID);
	const checkRunId = parsePositiveInt(env.CHECK_RUN_ID);

	const runDir = findLatestRunDir(env.OPENROAD_REVIEW_HOME, prNumber);
	const result = runDir ? readJsonFile<RunResult>(join(runDir, "findings.json")) : undefined;
	const posted = runDir ? readJsonFile<PostedReviewInfo>(join(runDir, "posted.json")) : undefined;

	const summary: FinalizeSummary = {
		runDir,
		checkRunUpdated: false,
		minimizedIds: [],
	};

	if (checkRunId !== undefined && repo) {
		try {
			await gh.updateCheckRun(repo, checkRunId, {
				status: "completed",
				conclusion: "neutral",
				completed_at: now().toISOString(),
				output: {
					title: formatCheckRunTitle(outcome, result),
					summary: formatCheckRunSummary(outcome, result, posted),
				},
			});
			summary.checkRunUpdated = true;
		} catch (err) {
			logger.warning(
				`Failed to update check run ${checkRunId}: ${err instanceof Error ? err.message : String(err)}`,
			);
		}
	}

	if (commentId !== undefined && repo) {
		const reaction = outcome === "success" ? "rocket" : "confused";
		try {
			await gh.addCommentReaction(repo, commentId, reaction);
			summary.reactionAdded = reaction;
		} catch (err) {
			logger.warning(
				`Failed to add ${reaction} reaction to comment ${commentId}: ${err instanceof Error ? err.message : String(err)}`,
			);
		}
	}

	if (outcome === "success" && post && prNumber !== undefined && repo) {
		if (!posted) {
			logger.warning("Skipping minimization of earlier reviews: posted.json not found for this run");
		} else {
			try {
				const reviews = await gh.listPullRequestReviews(repo, prNumber);
				const toMinimize = selectOutdatedBotNodeIds(reviews, {
					reviewId: posted.review_id,
					nodeId: posted.node_id,
				});
				for (const nodeId of toMinimize) {
					try {
						await gh.minimizeComment(nodeId);
						summary.minimizedIds.push(nodeId);
					} catch (err) {
						logger.warning(
							`Failed to minimize node ${nodeId}: ${err instanceof Error ? err.message : String(err)}`,
						);
					}
				}
			} catch (err) {
				logger.warning(
					`Failed to list/minimize earlier reviews for PR #${prNumber}: ${err instanceof Error ? err.message : String(err)}`,
				);
			}
		}
	}

	return summary;
}
