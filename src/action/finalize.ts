/**
 * Finalize step for the OpenROAD-review GitHub Action: completes the neutral
 * check run, adds a completion reaction to the triggering comment, minimizes
 * earlier bot reviews as OUTDATED after a successful post, and posts a notice
 * on the pull request when the review timed out or failed.
 * Every sub-step failure is logged as a warning; finalize always exits 0.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { redactCloudProject } from "../core/redact.ts";
import { type RunResult, STOPPED_EARLY_NOTICE } from "../core/schema.ts";
import { REVIEW_MARKER } from "../source/github-post.ts";
import {
	type ActionsLogger,
	defaultLogger,
	type FetchFn,
	GitHubClient,
	parsePositiveInt,
	type ReviewNode,
	workflowRunUrl,
} from "./github.ts";

/** The notice is the only sign of a lost review, so one bad response must not drop it. */
const NOTICE_ATTEMPTS = 3;

export interface PostedReviewInfo {
	review_id?: number;
	node_id?: string;
	url?: string;
	inline_count?: number;
	labels?: string[];
}

export interface RunFinalizeOptions {
	env?: Record<string, string | undefined>;
	fetchFn?: FetchFn;
	logger?: ActionsLogger;
	now?: () => Date;
	sleep?: (ms: number) => Promise<void>;
}

export interface FinalizeSummary {
	runDir?: string;
	checkRunUpdated: boolean;
	reactionAdded?: "rocket" | "confused";
	minimizedIds: string[];
	/** True when a "timed out" or "did not complete" notice was posted on the PR. */
	noticePosted: boolean;
}

/** `cancelled` covers runs replaced by a newer one and runs stopped by a person. */
export type ReviewStatus = "success" | "timed_out" | "failure" | "cancelled";

/**
 * Classifies a run from its step outcomes. The review step stops itself at the
 * deadline and says so, so a cancelled review step was replaced or stopped by a
 * person. Nothing stops a PR checkout that hangs except the job's own limit,
 * which reports it as cancelled after the deadline.
 */
export function reviewStatus(run: {
	reviewOutcome: string;
	reviewTimedOut: boolean;
	checkoutOutcome: string;
	pastDeadline: boolean;
}): ReviewStatus {
	if (run.reviewOutcome === "success") return "success";
	if (run.reviewOutcome === "failure") return run.reviewTimedOut ? "timed_out" : "failure";
	if (run.checkoutOutcome === "failure") return "failure";
	if (run.checkoutOutcome === "cancelled" && run.pastDeadline) return "timed_out";
	return "cancelled";
}

/** Review body that tells PR readers why no findings were posted. */
export function formatIncompleteNotice(
	status: "timed_out" | "failure",
	details: { headSha?: string; timeoutMinutes?: number; runUrl?: string },
): string {
	const commit = details.headSha ? ` of commit ${details.headSha.slice(0, 12)}` : "";
	const limit = details.timeoutMinutes ? ` within the ${details.timeoutMinutes}-minute limit` : " in time";
	const what =
		status === "timed_out"
			? `**Review timed out.** The review${commit} did not finish${limit}, so no findings were posted.`
			: `**Review did not complete.** The review${commit} failed, so no findings were posted.`;
	const log = details.runUrl ? ` See the [workflow run](${details.runUrl}) for details.` : "";
	return [
		"## OpenROAD Review",
		"",
		"> [!WARNING]",
		`> ${what}`,
		"",
		`Anyone with write access can comment \`/review\` to try again.${log}`,
		"",
		REVIEW_MARKER,
	].join("\n");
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
	if (outcome === "timed_out") return "Review timed out";
	if (outcome !== "success" || !result) {
		return "Review did not complete";
	}
	const hasErrors = result.usage.some((u) => u.error);
	const prefix = hasErrors ? "Incomplete: " : "";
	const bugs = result.findings.filter((f) => f.kind === "bug").length;
	const questions = result.findings.filter((f) => f.kind === "question").length;
	if (bugs === 0 && questions === 0) {
		if (result.stopped_early && !hasErrors) return "Stopped early: no correctness findings so far";
		return `${prefix}No correctness findings`;
	}
	const parts: string[] = [];
	if (bugs > 0) parts.push(`${bugs} ${bugs === 1 ? "bug" : "bugs"}`);
	if (questions > 0) parts.push(`${questions} ${questions === 1 ? "question" : "questions"}`);
	const state = hasErrors ? prefix : result.stopped_early ? "Stopped early: " : "";
	return `${state}${parts.join(", ")}`;
}

export function formatCheckRunSummary(
	outcome: string,
	result?: RunResult,
	posted?: PostedReviewInfo,
): string {
	if (outcome !== "success" || !result) {
		const lines = [`Review did not complete (outcome: \`${outcome || "unknown"}\`).`];
		const errors = result?.usage.filter((u) => u.error).map((u) => `- \`${u.stage}\`: ${redactCloudProject(u.error!)}`) ?? [];
		if (errors.length > 0) lines.push("", ...errors);
		if (posted?.url) lines.push("", `- **Review:** [View posted review](${posted.url})`);
		return lines.join("\n");
	}

	const bugs = result.findings.filter((f) => f.kind === "bug").length;
	const questions = result.findings.filter((f) => f.kind === "question").length;
	const hygieneFlags = result.hygiene.filter((h) => h.status === "flag").length;
	const models = [...new Set(result.usage.map((u) => u.model).filter(Boolean))];
	const errors = result.usage.filter((u) => u.error).map((u) => `- \`${u.stage}\`: ${redactCloudProject(u.error!)}`);

	const lines: string[] = [
		...(result.stopped_early ? [`**Review stopped early.** ${STOPPED_EARLY_NOTICE}`, ""] : []),
		`- **Findings:** ${bugs} ${bugs === 1 ? "bug" : "bugs"}, ${questions} ${questions === 1 ? "question" : "questions"}${hygieneFlags > 0 ? `, ${hygieneFlags} hygiene ${hygieneFlags === 1 ? "flag" : "flags"}` : ""}`,
	];
	const a = result.merge_assessment;
	if (a) lines.push(`- **Merge assessment:** ${a.verdict} (risk: ${a.risk})`);
	const labels = posted ? posted.labels : result.labels;
	if (labels && labels.length > 0) {
		const heading = posted ? "Labels" : "Suggested labels";
		lines.push(`- **${heading}:** ${labels.map((l) => `\`${l.replace(/`/g, "")}\``).join(", ")}`);
	}
	if (models.length === 1) lines.push(`- **Model:** \`${models[0]}\``);
	else if (models.length > 1) lines.push(`- **Models:** ${models.map((m) => `\`${m}\``).join(", ")}`);
	lines.push(`- **Cost:** $${result.totals.cost_usd.toFixed(2)} (${Math.round(result.totals.seconds)}s)`);
	if (posted?.url) {
		const inlineSuffix =
			typeof posted.inline_count === "number"
				? ` (${posted.inline_count} inline ${posted.inline_count === 1 ? "comment" : "comments"})`
				: "";
		lines.push(`- **Review:** [View posted review](${posted.url})${inlineSuffix}`);
	}
	if (errors.length > 0) lines.push("", "**Incomplete stages:**", ...errors);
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
	const sleep = opts.sleep ?? ((ms: number) => Bun.sleep(ms));
	const gh = GitHubClient.fromEnv(env, opts.fetchFn);

	const repo = env.GITHUB_REPOSITORY ?? "";
	const deadline = parsePositiveInt(env.DEADLINE);
	const status = reviewStatus({
		reviewOutcome: env.REVIEW_OUTCOME ?? "",
		reviewTimedOut: env.REVIEW_TIMED_OUT === "true",
		checkoutOutcome: env.CHECKOUT_OUTCOME ?? "",
		pastDeadline: deadline !== undefined && now().getTime() >= deadline * 1000,
	});
	// Same test as the review step in action.yml, so both agree on a dry run.
	const post = env.INPUT_POST === "true";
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
		noticePosted: false,
	};

	if (checkRunId !== undefined && repo) {
		try {
			await gh.updateCheckRun(repo, checkRunId, {
				status: "completed",
				conclusion: "neutral",
				completed_at: now().toISOString(),
				output: {
					title: formatCheckRunTitle(status, result),
					summary: formatCheckRunSummary(status, result, posted),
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
		const reaction = status === "success" ? "rocket" : "confused";
		try {
			await gh.addCommentReaction(repo, commentId, reaction);
			summary.reactionAdded = reaction;
		} catch (err) {
			logger.warning(
				`Failed to add ${reaction} reaction to comment ${commentId}: ${err instanceof Error ? err.message : String(err)}`,
			);
		}
	}

	// A run that stopped after posting its review has nothing left to report, and
	// a cancelled run was either replaced by a newer one or stopped on purpose.
	if ((status === "timed_out" || status === "failure") && post && !posted && prNumber !== undefined && repo) {
		const body = formatIncompleteNotice(status, {
			headSha: env.HEAD_SHA,
			timeoutMinutes: parsePositiveInt(env.INPUT_TIMEOUT_MINUTES),
			runUrl: workflowRunUrl(env),
		});
		for (let attempt = 1; !summary.noticePosted && attempt <= NOTICE_ATTEMPTS; attempt++) {
			try {
				await gh.createCommentReview(repo, prNumber, body);
				summary.noticePosted = true;
			} catch (err) {
				logger.warning(
					`Failed to post the incomplete-review notice on PR #${prNumber} (attempt ${attempt} of ${NOTICE_ATTEMPTS}): ${err instanceof Error ? err.message : String(err)}`,
				);
				if (attempt < NOTICE_ATTEMPTS) await sleep(10_000 * attempt);
			}
		}
	}

	// A review that stopped early or had a failed stage can miss what an earlier one found, so it replaces nothing.
	if (status === "success" && !result?.stopped_early && !result?.usage.some((u) => u.error) && post && prNumber !== undefined && repo) {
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
