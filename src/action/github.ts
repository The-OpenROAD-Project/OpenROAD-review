/**
 * Minimal GitHub REST and GraphQL client plus GitHub Actions output/annotation
 * helpers for the composite action's gate and finalize steps.
 */
import { appendFileSync } from "node:fs";

export type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

export interface GitHubClientOptions {
	token?: string;
	apiUrl?: string;
	graphqlUrl?: string;
	fetchFn?: FetchFn;
}

export interface CollaboratorPermission {
	permission?: string;
	role_name?: string;
}

export interface PullRequestInfo {
	number: number;
	state: string;
	draft?: boolean;
	head: {
		sha: string;
	};
	base?: {
		sha?: string;
		ref?: string;
	};
}

export interface ReviewCommentNode {
	id: string;
	body: string;
	isMinimized: boolean;
	/** True when the token's identity (the bot) wrote it. */
	viewerDidAuthor?: boolean;
}

export interface ReviewNode {
	id: string;
	databaseId?: number | null;
	body: string;
	isMinimized: boolean;
	/** True when the token's identity (the bot) wrote it. */
	viewerDidAuthor?: boolean;
	comments: ReviewCommentNode[];
}

export class GitHubApiError extends Error {
	readonly status: number;
	readonly body: string;

	constructor(method: string, url: string, status: number, body: string) {
		super(`GitHub API ${method} ${url} failed (${status}): ${body.slice(0, 300)}`);
		this.name = "GitHubApiError";
		this.status = status;
		this.body = body;
	}
}

function stripTrailingSlash(url: string): string {
	return url.replace(/\/+$/, "");
}

function splitRepo(repo: string): { owner: string; name: string } {
	const idx = repo.indexOf("/");
	if (idx <= 0 || idx === repo.length - 1) {
		throw new Error(`Invalid GITHUB_REPOSITORY "${repo}" (expected owner/name)`);
	}
	return { owner: repo.slice(0, idx), name: repo.slice(idx + 1) };
}

export class GitHubClient {
	readonly apiUrl: string;
	readonly graphqlUrl: string;
	private readonly token: string;
	private readonly fetchFn: FetchFn;

	constructor(opts: GitHubClientOptions = {}) {
		this.token = opts.token ?? "";
		this.apiUrl = stripTrailingSlash(opts.apiUrl || "https://api.github.com");
		this.graphqlUrl = stripTrailingSlash(opts.graphqlUrl || "https://api.github.com/graphql");
		this.fetchFn = opts.fetchFn ?? ((input, init) => fetch(input, init));
	}

	static fromEnv(env: Record<string, string | undefined> = process.env, fetchFn?: FetchFn): GitHubClient {
		return new GitHubClient({
			token: env.GH_TOKEN ?? "",
			apiUrl: env.GITHUB_API_URL || "https://api.github.com",
			graphqlUrl: env.GITHUB_GRAPHQL_URL || "https://api.github.com/graphql",
			fetchFn,
		});
	}

	private headers(hasBody: boolean): Record<string, string> {
		const h: Record<string, string> = {
			Accept: "application/vnd.github+json",
			"X-GitHub-Api-Version": "2022-11-28",
			"User-Agent": "openroad-review",
		};
		if (this.token) h.Authorization = `Bearer ${this.token}`;
		if (hasBody) h["Content-Type"] = "application/json";
		return h;
	}

	private async rest<T>(method: string, path: string, body?: unknown): Promise<{ status: number; data: T }> {
		const url = `${this.apiUrl}${path}`;
		const res = await this.fetchFn(url, {
			method,
			headers: this.headers(body !== undefined),
			body: body !== undefined ? JSON.stringify(body) : undefined,
		});
		const text = await res.text();
		if (!res.ok) {
			throw new GitHubApiError(method, url, res.status, text);
		}
		const data = text ? (JSON.parse(text) as T) : (undefined as T);
		return { status: res.status, data };
	}

	async getCollaboratorPermission(repo: string, username: string): Promise<CollaboratorPermission | null> {
		const url = `${this.apiUrl}/repos/${repo}/collaborators/${encodeURIComponent(username)}/permission`;
		const res = await this.fetchFn(url, {
			method: "GET",
			headers: this.headers(false),
		});
		if (res.status === 404) return null;
		const text = await res.text();
		if (!res.ok) {
			throw new GitHubApiError("GET", url, res.status, text);
		}
		return JSON.parse(text) as CollaboratorPermission;
	}

	async getPullRequest(repo: string, prNumber: number): Promise<PullRequestInfo> {
		const { data } = await this.rest<PullRequestInfo>("GET", `/repos/${repo}/pulls/${prNumber}`);
		return data;
	}

	async addCommentReaction(repo: string, commentId: number, content: "eyes" | "rocket" | "confused"): Promise<void> {
		await this.rest("POST", `/repos/${repo}/issues/comments/${commentId}/reactions`, { content });
	}

	async createCheckRun(
		repo: string,
		params: {
			name: string;
			head_sha: string;
			status: "in_progress";
			details_url?: string;
		},
	): Promise<{ id: number }> {
		const { data } = await this.rest<{ id: number }>("POST", `/repos/${repo}/check-runs`, params);
		return data;
	}

	async updateCheckRun(
		repo: string,
		checkRunId: number,
		params: {
			status: "completed";
			conclusion: "neutral";
			completed_at: string;
			output: {
				title: string;
				summary: string;
			};
		},
	): Promise<void> {
		await this.rest("PATCH", `/repos/${repo}/check-runs/${checkRunId}`, params);
	}

	/** Posts a body-only `COMMENT` review (never `APPROVE` or `REQUEST_CHANGES`). */
	async createCommentReview(
		repo: string,
		prNumber: number,
		body: string,
	): Promise<void> {
		await this.rest("POST", `/repos/${repo}/pulls/${prNumber}/reviews`, { body, event: "COMMENT" });
	}

	async graphql<T>(query: string, variables?: Record<string, unknown>): Promise<T> {
		const res = await this.fetchFn(this.graphqlUrl, {
			method: "POST",
			headers: this.headers(true),
			body: JSON.stringify({ query, variables }),
		});
		const text = await res.text();
		if (!res.ok) {
			throw new GitHubApiError("POST", this.graphqlUrl, res.status, text);
		}
		const parsed = JSON.parse(text) as { data?: T; errors?: Array<{ message?: string }> };
		if (parsed.errors && parsed.errors.length > 0) {
			const msg = parsed.errors.map((e) => e.message ?? "unknown GraphQL error").join("; ");
			throw new Error(`GitHub GraphQL error: ${msg}`);
		}
		if (parsed.data === undefined) {
			throw new Error("GitHub GraphQL response missing data");
		}
		return parsed.data;
	}

	async listPullRequestReviews(repo: string, prNumber: number): Promise<ReviewNode[]> {
		const { owner, name } = splitRepo(repo);
		const query = `
			query($owner: String!, $name: String!, $number: Int!, $cursor: String) {
				repository(owner: $owner, name: $name) {
					pullRequest(number: $number) {
						reviews(first: 100, after: $cursor) {
							pageInfo {
								hasNextPage
								endCursor
							}
							nodes {
								id
								databaseId
								body
								isMinimized
								viewerDidAuthor
								comments(first: 100) {
									nodes {
										id
										body
										isMinimized
										viewerDidAuthor
									}
								}
							}
						}
					}
				}
			}
		`;
		interface QueryResp {
			repository?: {
				pullRequest?: {
					reviews?: {
						pageInfo: { hasNextPage: boolean; endCursor: string | null };
						nodes: Array<{
							id: string;
							databaseId?: number | null;
							body: string;
							isMinimized: boolean;
							viewerDidAuthor?: boolean;
							comments?: {
								nodes: Array<{ id: string; body: string; isMinimized: boolean; viewerDidAuthor?: boolean } | null>;
							};
						} | null>;
					};
				} | null;
			} | null;
		}

		const reviews: ReviewNode[] = [];
		let cursor: string | null = null;
		for (;;) {
			const data: QueryResp = await this.graphql<QueryResp>(query, { owner, name, number: prNumber, cursor });
			const conn = data.repository?.pullRequest?.reviews;
			if (!conn) break;
			for (const node of conn.nodes) {
				if (!node) continue;
				const comments: ReviewCommentNode[] = [];
				for (const c of node.comments?.nodes ?? []) {
					if (c) comments.push({ ...c, viewerDidAuthor: Boolean(c.viewerDidAuthor) });
				}
				reviews.push({
					id: node.id,
					databaseId: node.databaseId,
					body: node.body ?? "",
					isMinimized: Boolean(node.isMinimized),
					viewerDidAuthor: Boolean(node.viewerDidAuthor),
					comments,
				});
			}
			if (!conn.pageInfo.hasNextPage || !conn.pageInfo.endCursor) break;
			cursor = conn.pageInfo.endCursor;
		}
		return reviews;
	}

	async minimizeComment(subjectId: string): Promise<void> {
		const mutation = `
			mutation($subjectId: ID!) {
				minimizeComment(input: { subjectId: $subjectId, classifier: OUTDATED }) {
					minimizedComment {
						isMinimized
					}
				}
			}
		`;
		await this.graphql(mutation, { subjectId });
	}
}

/** URL of the current workflow run, when the environment names one. */
export function workflowRunUrl(env: Record<string, string | undefined>): string | undefined {
	if (!env.GITHUB_RUN_ID || !env.GITHUB_REPOSITORY) return undefined;
	const serverUrl = stripTrailingSlash(env.GITHUB_SERVER_URL || "https://github.com");
	return `${serverUrl}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`;
}

export function parsePositiveInt(raw: string | undefined): number | undefined {
	if (!raw) return undefined;
	const trimmed = raw.trim();
	if (!/^\d+$/.test(trimmed)) return undefined;
	const n = Number(trimmed);
	return Number.isSafeInteger(n) && n > 0 ? n : undefined;
}

export interface ActionsLogger {
	notice(msg: string): void;
	warning(msg: string): void;
	error(msg: string): void;
}

function escapeAnnotation(msg: string): string {
	return msg.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
}

export const defaultLogger: ActionsLogger = {
	notice: (msg) => process.stdout.write(`::notice::${escapeAnnotation(msg)}\n`),
	warning: (msg) => process.stdout.write(`::warning::${escapeAnnotation(msg)}\n`),
	error: (msg) => process.stdout.write(`::error::${escapeAnnotation(msg)}\n`),
};

export function writeGithubOutputs(outputPath: string | undefined, outputs: Record<string, string>): void {
	if (!outputPath) return;
	const lines = Object.entries(outputs)
		.map(([key, value]) => `${key}=${value.replace(/[\r\n]+/g, " ")}\n`)
		.join("");
	appendFileSync(outputPath, lines, "utf8");
}
