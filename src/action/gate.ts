/**
 * Trigger gate for the OpenROAD-review GitHub Action: `/review` needs write
 * permission, auto-review runs on every non-draft PR.
 * Pure decision logic (`decideGate`, `isReviewCommand`, `hasWritePermission`)
 * is separated from GitHub API I/O (`runGate`).
 */
import { existsSync, readFileSync } from "node:fs";
import {
	type ActionsLogger,
	type CollaboratorPermission,
	defaultLogger,
	type FetchFn,
	GitHubClient,
	parsePositiveInt,
	workflowRunUrl,
	writeGithubOutputs,
} from "./github.ts";

export interface GitHubUser {
	login?: string;
	type?: string;
}

export interface GitHubEventPayload {
	action?: string;
	issue?: {
		number?: number;
		state?: string;
		pull_request?: unknown;
	};
	comment?: {
		id?: number;
		body?: string;
		user?: GitHubUser;
	};
	pull_request?: {
		number?: number;
		state?: string;
		draft?: boolean;
		user?: GitHubUser;
	};
}

export interface GateInput {
	eventName: string;
	payload: GitHubEventPayload;
	inputPrNumber?: string;
	autoReview: boolean;
}

export type GateDecision =
	| {
			run: true;
			source: "explicit" | "issue_comment" | "pull_request";
			prNumber: number;
			commentId?: number;
			reason: string;
	  }
	| {
			run: false;
			reason: string;
	  };

export interface GateResult {
	run: boolean;
	prNumber?: number;
	headSha?: string;
	baseSha?: string;
	baseRef?: string;
	commentId?: number;
	checkRunId?: number;
	/** Unix time in seconds at which the reviewer is asked to submit what it has. */
	softDeadline?: number;
	/** Unix time in seconds at which the review counts as timed out. */
	deadline?: number;
	reason: string;
}

/**
 * Share of the time limit after which the reviewer is asked to submit what it
 * has: 30 of the default 45 minutes. The rest is for the turn in flight, the
 * submit, and posting.
 */
const SOFT_LIMIT_SHARE = 2 / 3;

export type PermissionChecker = (username: string) => Promise<CollaboratorPermission | null>;

const AUTO_REVIEW_ACTIONS = new Set(["opened", "reopened", "ready_for_review"]);

/**
 * Matches `/review` with no arguments on the comment's first non-empty line,
 * trimmed and case-insensitive.
 */
export function isReviewCommand(body: string | undefined): boolean {
	if (!body) return false;
	const firstLine = body
		.split(/\r?\n/)
		.map((line) => line.trim())
		.find((line) => line.length > 0);
	// Accept trailing text so "/review please" also works.
	return firstLine !== undefined && firstLine.toLowerCase().startsWith("/review");
}

/**
 * Accepts write-or-higher repository access: `permission` in {admin, write}
 * or `role_name` in {admin, maintain, write}.
 */
export function hasWritePermission(perm: CollaboratorPermission | null | undefined): boolean {
	if (!perm) return false;
	const p = perm.permission?.toLowerCase();
	if (p === "admin" || p === "write") return true;
	const r = perm.role_name?.toLowerCase();
	return r === "admin" || r === "maintain" || r === "write";
}

export async function decideGate(input: GateInput, checkPermission: PermissionChecker): Promise<GateDecision> {
	const explicitPrRaw = input.inputPrNumber?.trim();
	if (explicitPrRaw) {
		const prNumber = parsePositiveInt(explicitPrRaw);
		if (!prNumber) {
			return { run: false, reason: `invalid pr_number input "${explicitPrRaw}"` };
		}
		return {
			run: true,
			source: "explicit",
			prNumber,
			reason: `explicit pr_number #${prNumber}`,
		};
	}

	const { eventName, payload } = input;

	if (eventName === "issue_comment") {
		if (payload.action !== "created") {
			return { run: false, reason: `issue_comment action "${payload.action ?? ""}" is not "created"` };
		}
		const issue = payload.issue;
		if (!issue?.pull_request) {
			return { run: false, reason: "comment is on an issue, not a pull request" };
		}
		const prNumber = issue.number;
		if (typeof prNumber !== "number" || prNumber <= 0) {
			return { run: false, reason: "issue_comment payload missing pull request number" };
		}
		if (issue.state === "closed") {
			return { run: false, reason: `pull request #${prNumber} is closed` };
		}
		const user = payload.comment?.user;
		if (user?.type === "Bot") {
			return { run: false, reason: `comment author "${user.login ?? "bot"}" is a bot` };
		}
		if (!isReviewCommand(payload.comment?.body)) {
			return { run: false, reason: "comment does not start with /review" };
		}
		const login = user?.login;
		if (!login) {
			return { run: false, reason: "comment payload missing author login" };
		}
		const perm = await checkPermission(login);
		if (!hasWritePermission(perm)) {
			return { run: false, reason: `commenter "${login}" does not have write permission` };
		}
		return {
			run: true,
			source: "issue_comment",
			prNumber,
			commentId: typeof payload.comment?.id === "number" ? payload.comment.id : undefined,
			reason: `/review requested by ${login}`,
		};
	}

	if (eventName === "pull_request" || eventName === "pull_request_target") {
		const action = payload.action ?? "";
		if (!AUTO_REVIEW_ACTIONS.has(action)) {
			return { run: false, reason: `${eventName} action "${action}" does not trigger auto-review` };
		}
		if (!input.autoReview) {
			return { run: false, reason: "auto_review is disabled" };
		}
		const pr = payload.pull_request;
		const prNumber = pr?.number;
		if (typeof prNumber !== "number" || prNumber <= 0) {
			return { run: false, reason: `${eventName} payload missing pull request number` };
		}
		if (pr?.draft) {
			return { run: false, reason: `pull request #${prNumber} is a draft` };
		}
		if (pr?.state === "closed") {
			return { run: false, reason: `pull request #${prNumber} is closed` };
		}
		// Every non-draft PR is auto-reviewed, whoever wrote it. The PR branch is
		// only read, never built or executed, so the author needs no permission.
		const login = pr?.user?.login ?? "unknown author";
		return {
			run: true,
			source: "pull_request",
			prNumber,
			reason: `auto-review on ${action} by ${login}`,
		};
	}

	return { run: false, reason: `event "${eventName || "(none)"}" does not trigger review` };
}

export interface RunGateOptions {
	env?: Record<string, string | undefined>;
	fetchFn?: FetchFn;
	logger?: ActionsLogger;
	now?: () => Date;
}

function readEventPayload(eventPath: string | undefined): GitHubEventPayload {
	if (!eventPath || !existsSync(eventPath)) return {};
	const text = readFileSync(eventPath, "utf8").trim();
	if (!text) return {};
	return JSON.parse(text) as GitHubEventPayload;
}

async function evaluateGate(
	opts: RunGateOptions,
	allowPrOverride = true,
): Promise<{
	env: Record<string, string | undefined>;
	logger: ActionsLogger;
	gh: GitHubClient;
	repo: string;
	eventName: string;
	decision: GateDecision;
}> {
	const env = opts.env ?? process.env;
	const logger = opts.logger ?? defaultLogger;
	const gh = GitHubClient.fromEnv(env, opts.fetchFn);
	const repo = env.GITHUB_REPOSITORY ?? "";
	const eventName = env.GITHUB_EVENT_NAME ?? "";
	const payload = readEventPayload(env.GITHUB_EVENT_PATH);
	const autoReview = (env.INPUT_AUTO_REVIEW ?? "false").trim().toLowerCase() === "true";

	const decision = await decideGate(
		{
			eventName,
			payload,
			inputPrNumber: allowPrOverride ? env.INPUT_PR_NUMBER : "",
			autoReview,
		},
		(username) => {
			if (!repo) throw new Error("GITHUB_REPOSITORY is required for permission checks");
			return gh.getCollaboratorPermission(repo, username);
		},
	);
	return { env, logger, gh, repo, eventName, decision };
}

/**
 * Side-effect-free trigger check for workflow pre-jobs that run outside the
 * review job's `cancel-in-progress` concurrency group. Only writes `run`.
 * Ignores ambient `INPUT_PR_NUMBER` so a runner env var cannot bypass comment validation.
 */
export async function runPreflight(opts: RunGateOptions = {}): Promise<{ run: boolean; reason: string }> {
	const { env, logger, decision } = await evaluateGate(opts, false);
	if (!decision.run) {
		logger.notice(`OpenROAD-review skipped: ${decision.reason}`);
		writeGithubOutputs(env.GITHUB_OUTPUT, { run: "false" });
		return { run: false, reason: decision.reason };
	}
	logger.notice(`OpenROAD-review preflight passed for PR #${decision.prNumber} (${decision.reason})`);
	writeGithubOutputs(env.GITHUB_OUTPUT, { run: "true" });
	return { run: true, reason: decision.reason };
}

export async function runGate(opts: RunGateOptions = {}): Promise<GateResult> {
	const { env, logger, gh, repo, eventName, decision } = await evaluateGate(opts);

	const writeSkip = (reason: string): GateResult => {
		logger.notice(`OpenROAD-review skipped: ${reason}`);
		writeGithubOutputs(env.GITHUB_OUTPUT, {
			run: "false",
			pr_number: "",
			head_sha: "",
			base_sha: "",
			base_ref: "",
			comment_id: "",
			check_run_id: "",
			soft_deadline: "",
			deadline: "",
		});
		return { run: false, reason };
	};

	if (!decision.run) {
		return writeSkip(decision.reason);
	}

	if (!repo) {
		throw new Error("GITHUB_REPOSITORY is required");
	}

	// The review budget starts here so that it covers the PR checkout too.
	const timeoutMinutes = parsePositiveInt(env.INPUT_TIMEOUT_MINUTES);
	if (timeoutMinutes === undefined) {
		throw new Error(`timeout_minutes must be a positive integer, got "${env.INPUT_TIMEOUT_MINUTES ?? ""}"`);
	}
	const now = opts.now ?? (() => new Date());
	const start = Math.floor(now().getTime() / 1000);
	const softDeadline = start + Math.round(timeoutMinutes * 60 * SOFT_LIMIT_SHARE);
	const deadline = start + timeoutMinutes * 60;

	const pr = await gh.getPullRequest(repo, decision.prNumber);
	if (decision.source !== "explicit" && pr.state !== "open") {
		return writeSkip(`pull request #${decision.prNumber} is ${pr.state}`);
	}

	const headSha = pr.head?.sha?.trim();
	if (!headSha) {
		throw new Error(`PR #${decision.prNumber} response did not include head.sha`);
	}
	const baseSha = pr.base?.sha?.trim() || "";
	const baseRef = pr.base?.ref?.trim() || "";

	if (decision.commentId !== undefined) {
		try {
			await gh.addCommentReaction(repo, decision.commentId, "eyes");
		} catch (err) {
			logger.warning(
				`Failed to add eyes reaction to comment ${decision.commentId}: ${err instanceof Error ? err.message : String(err)}`,
			);
		}
	}

	// pull_request(_target) runs already show their Actions job on the PR head
	// commit; a second check run would duplicate it. /review and dispatch runs
	// execute against the default branch, so they need this check to surface.
	const jobShownOnHead = eventName === "pull_request" || eventName === "pull_request_target";
	let checkRunId: number | undefined;
	if (!jobShownOnHead) {
		try {
			const created = await gh.createCheckRun(repo, {
				name: "OpenROAD Review",
				head_sha: headSha,
				status: "in_progress",
				details_url: workflowRunUrl(env),
			});
			checkRunId = created.id;
		} catch (err) {
			logger.warning(`Failed to create check run: ${err instanceof Error ? err.message : String(err)}`);
		}
	}

	logger.notice(`OpenROAD-review running for PR #${decision.prNumber} (${decision.reason})`);
	writeGithubOutputs(env.GITHUB_OUTPUT, {
		run: "true",
		pr_number: String(decision.prNumber),
		head_sha: headSha,
		base_sha: baseSha,
		base_ref: baseRef,
		comment_id: decision.commentId !== undefined ? String(decision.commentId) : "",
		check_run_id: checkRunId !== undefined ? String(checkRunId) : "",
		soft_deadline: String(softDeadline),
		deadline: String(deadline),
	});

	return {
		run: true,
		prNumber: decision.prNumber,
		headSha,
		baseSha: baseSha || undefined,
		baseRef: baseRef || undefined,
		commentId: decision.commentId,
		checkRunId,
		softDeadline,
		deadline,
		reason: decision.reason,
	};
}
