import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	findLatestRunDir,
	formatCheckRunSummary,
	formatCheckRunTitle,
	reviewStatus,
	runFinalize,
	selectOutdatedBotNodeIds,
} from "../src/action/finalize.ts";
import {
	decideGate,
	type GitHubEventPayload,
	hasWritePermission,
	isReviewCommand,
	runGate,
	runPreflight,
} from "../src/action/gate.ts";
import type { ActionsLogger, CollaboratorPermission, FetchFn, ReviewNode } from "../src/action/github.ts";
import type { RunResult } from "../src/core/schema.ts";
import { REVIEW_MARKER } from "../src/source/github-post.ts";

interface RecordedRequest {
	method: string;
	url: string;
	body?: unknown;
}

function makeLogger() {
	const notices: string[] = [];
	const warnings: string[] = [];
	const errors: string[] = [];
	const logger: ActionsLogger = {
		notice: (m) => notices.push(m),
		warning: (m) => warnings.push(m),
		error: (m) => errors.push(m),
	};
	return { logger, notices, warnings, errors };
}

function jsonResponse(data: unknown, status = 200): Response {
	return new Response(JSON.stringify(data), {
		status,
		headers: { "Content-Type": "application/json" },
	});
}

function makeRunResult(findings: RunResult["findings"], cost = 1.25): RunResult {
	return {
		schema_version: 2,
		tool_version: "0.1.0",
		engine: "pi",
		tools_mode: "read-only",
		profile_fingerprint: "abc",
		discovered_docs: [],
		discovered_skills: [],
		started_at: "2026-12-08T10:00:00Z",
		finished_at: "2026-12-08T10:05:00Z",
		target: {
			kind: "pr",
			repo: "org/repo",
			pr: 42,
			base: "111111111111",
			head: "222222222222",
			files: ["src/a.cc"],
			additions: 10,
			deletions: 2,
		},
		findings,
		hygiene: [],
		usage: [
			{
				stage: "review",
				model: "google/gemini-4-neon",
				input_tokens: 1000,
				output_tokens: 500,
				thinking_tokens: 200,
				cache_read_tokens: 0,
				cost_usd: cost,
				tool_calls: 5,
				tools: { read_file: 5 },
				seconds: 42,
			},
		],
		totals: {
			input_tokens: 1000,
			output_tokens: 500,
			cost_usd: cost,
			seconds: 42,
		},
	};
}

function makeFinding(id: string, kind: "bug" | "question"): RunResult["findings"][number] {
	return {
		id,
		title: `${kind} ${id}`,
		severity: "high",
		kind,
		trigger: "t",
		consequence: "c",
		proof: "p",
		locations: [{ file: "src/a.cc", line: 1, code_snippet: "x" }],
	};
}

describe("action gate pure helpers", () => {
	test("isReviewCommand matches exact /review on first non-empty line, case-insensitive, no args", () => {
		expect(isReviewCommand("/review")).toBe(true);
		expect(isReviewCommand("  /REVIEW  ")).toBe(true);
		expect(isReviewCommand("\n\n  /Review\r\nmore text on line 2")).toBe(true);
		expect(isReviewCommand("/review extra")).toBe(false);
		expect(isReviewCommand("/review --model foo")).toBe(false);
		expect(isReviewCommand("please /review")).toBe(false);
		expect(isReviewCommand("   \n\t  ")).toBe(false);
		expect(isReviewCommand(undefined)).toBe(false);
	});

	test("hasWritePermission accepts admin/write permissions and admin/maintain/write role_name", () => {
		expect(hasWritePermission({ permission: "admin" })).toBe(true);
		expect(hasWritePermission({ permission: "write" })).toBe(true);
		expect(hasWritePermission({ permission: "read", role_name: "maintain" })).toBe(true);
		expect(hasWritePermission({ permission: "none", role_name: "write" })).toBe(true);
		expect(hasWritePermission({ permission: "read", role_name: "read" })).toBe(false);
		expect(hasWritePermission({ permission: "read", role_name: "triage" })).toBe(false);
		expect(hasWritePermission(null)).toBe(false);
	});
});

describe("action gate decision table", () => {
	const perms: Record<string, CollaboratorPermission | null> = {
		alice: { permission: "write", role_name: "write" },
		maintainer: { permission: "read", role_name: "maintain" },
		bob: { permission: "read", role_name: "read" },
		outsider: null,
	};
	const checkPerm = async (user: string) => perms[user] ?? null;

	const commentPayload = (overrides: Partial<GitHubEventPayload> = {}): GitHubEventPayload => ({
		action: "created",
		issue: { number: 42, state: "open", pull_request: { url: "https://api.github.com/repos/org/repo/pulls/42" } },
		comment: { id: 9001, body: "/review", user: { login: "alice", type: "User" } },
		...overrides,
	});

	const prPayload = (overrides: Partial<GitHubEventPayload> = {}): GitHubEventPayload => ({
		action: "opened",
		pull_request: { number: 77, state: "open", draft: false, user: { login: "alice", type: "User" } },
		...overrides,
	});

	test("comment /review by writer -> run", async () => {
		const res = await decideGate(
			{ eventName: "issue_comment", payload: commentPayload(), autoReview: false },
			checkPerm,
		);
		expect(res).toMatchObject({ run: true, source: "issue_comment", prNumber: 42, commentId: 9001 });
	});

	test("comment /review by maintainer (role_name maintain) -> run", async () => {
		const res = await decideGate(
			{
				eventName: "issue_comment",
				payload: commentPayload({ comment: { id: 9002, body: "\n /REVIEW ", user: { login: "maintainer", type: "User" } } }),
				autoReview: false,
			},
			checkPerm,
		);
		expect(res).toMatchObject({ run: true, prNumber: 42, commentId: 9002 });
	});

	test("comment /review by reader -> skip", async () => {
		const res = await decideGate(
			{
				eventName: "issue_comment",
				payload: commentPayload({ comment: { id: 9003, body: "/review", user: { login: "bob", type: "User" } } }),
				autoReview: true,
			},
			checkPerm,
		);
		expect(res.run).toBe(false);
	});

	test("comment /review by bot -> skip", async () => {
		let permChecked = false;
		const res = await decideGate(
			{
				eventName: "issue_comment",
				payload: commentPayload({
					comment: { id: 9004, body: "/review", user: { login: "openroad-review[bot]", type: "Bot" } },
				}),
				autoReview: true,
			},
			async () => {
				permChecked = true;
				return { permission: "admin" };
			},
		);
		expect(res.run).toBe(false);
		expect(permChecked).toBe(false);
	});

	test("non-/review comment -> skip", async () => {
		const res = await decideGate(
			{
				eventName: "issue_comment",
				payload: commentPayload({ comment: { id: 9005, body: "looks good!", user: { login: "alice", type: "User" } } }),
				autoReview: true,
			},
			checkPerm,
		);
		expect(res.run).toBe(false);
	});

	test("/review with extra arguments -> skip", async () => {
		const res = await decideGate(
			{
				eventName: "issue_comment",
				payload: commentPayload({ comment: { id: 9006, body: "/review extra", user: { login: "alice", type: "User" } } }),
				autoReview: true,
			},
			checkPerm,
		);
		expect(res.run).toBe(false);
	});

	test("comment on plain issue (no pull_request) -> skip", async () => {
		const res = await decideGate(
			{
				eventName: "issue_comment",
				payload: commentPayload({ issue: { number: 42, state: "open" } }),
				autoReview: true,
			},
			checkPerm,
		);
		expect(res.run).toBe(false);
	});

	test("comment /review on closed PR -> skip", async () => {
		const res = await decideGate(
			{
				eventName: "issue_comment",
				payload: commentPayload({
					issue: { number: 42, state: "closed", pull_request: {} },
				}),
				autoReview: true,
			},
			checkPerm,
		);
		expect(res.run).toBe(false);
	});

	test("auto-review on opened by writer -> run", async () => {
		const res = await decideGate(
			{ eventName: "pull_request_target", payload: prPayload(), autoReview: true },
			checkPerm,
		);
		expect(res).toMatchObject({ run: true, source: "pull_request", prNumber: 77 });
	});

	test("auto-review with auto_review false -> skip", async () => {
		const res = await decideGate(
			{ eventName: "pull_request_target", payload: prPayload(), autoReview: false },
			checkPerm,
		);
		expect(res.run).toBe(false);
	});

	test("draft opened -> skip", async () => {
		const res = await decideGate(
			{
				eventName: "pull_request",
				payload: prPayload({
					pull_request: { number: 77, state: "open", draft: true, user: { login: "alice", type: "User" } },
				}),
				autoReview: true,
			},
			checkPerm,
		);
		expect(res.run).toBe(false);
	});

	test("ready_for_review by writer -> run", async () => {
		const res = await decideGate(
			{
				eventName: "pull_request_target",
				payload: prPayload({ action: "ready_for_review" }),
				autoReview: true,
			},
			checkPerm,
		);
		expect(res).toMatchObject({ run: true, prNumber: 77 });
	});

	test("reopened by reader -> run without permission check", async () => {
		let permChecked = false;
		const res = await decideGate(
			{
				eventName: "pull_request_target",
				payload: prPayload({
					action: "reopened",
					pull_request: { number: 77, state: "open", draft: false, user: { login: "bob", type: "User" } },
				}),
				autoReview: true,
			},
			async (login) => {
				permChecked = true;
				return checkPerm(login);
			},
		);
		expect(res).toMatchObject({ run: true, source: "pull_request", prNumber: 77 });
		expect(permChecked).toBe(false);
	});

	test("unsupported pull_request action (synchronize) -> skip", async () => {
		const res = await decideGate(
			{ eventName: "pull_request", payload: prPayload({ action: "synchronize" }), autoReview: true },
			checkPerm,
		);
		expect(res.run).toBe(false);
	});

	test("explicit pr_number -> run without permission gate", async () => {
		let permChecked = false;
		const res = await decideGate(
			{ eventName: "workflow_dispatch", payload: {}, inputPrNumber: "123", autoReview: false },
			async () => {
				permChecked = true;
				return null;
			},
		);
		expect(res).toMatchObject({ run: true, source: "explicit", prNumber: 123 });
		expect(permChecked).toBe(false);
	});
});

describe("runGate end-to-end with fake fetch", () => {
	test("handles /review on a draft PR, adds eyes reaction, creates in_progress check run, and writes outputs", async () => {
		const dir = mkdtempSync(join(tmpdir(), "or-gate-test-"));
		try {
			const eventPath = join(dir, "event.json");
			const outputPath = join(dir, "github-output.txt");
			writeFileSync(
				eventPath,
				JSON.stringify({
					action: "created",
					issue: { number: 42, state: "open", pull_request: {} },
					comment: { id: 555, body: "/review", user: { login: "alice", type: "User" } },
				}),
			);
			writeFileSync(outputPath, "");

			const HEAD_SHA = "deadbeef1234567890abcdef1234567890abcdef";
			const BASE_SHA = "cafebabe567890abcdef1234567890abcdef1234";
			const calls: RecordedRequest[] = [];
			const fakeFetch: FetchFn = async (url, init) => {
				const method = init?.method ?? "GET";
				const body = init?.body ? JSON.parse(String(init.body)) : undefined;
				calls.push({ method, url, body });

				if (url.endsWith("/repos/org/repo/collaborators/alice/permission")) {
					return jsonResponse({ permission: "write", role_name: "write" });
				}
				if (url.endsWith("/repos/org/repo/pulls/42")) {
					// Draft PRs ARE allowed for /review
					return jsonResponse({
						number: 42,
						state: "open",
						draft: true,
						head: { sha: HEAD_SHA },
						base: { sha: BASE_SHA, ref: "main" },
					});
				}
				if (url.endsWith("/repos/org/repo/issues/comments/555/reactions")) {
					return jsonResponse({ id: 1, content: "eyes" }, 201);
				}
				if (url.endsWith("/repos/org/repo/check-runs")) {
					return jsonResponse({ id: 8888 }, 201);
				}
				return jsonResponse({ message: "unexpected" }, 404);
			};

			const { logger, warnings } = makeLogger();
			const result = await runGate({
				env: {
					GH_TOKEN: "tok",
					GITHUB_API_URL: "https://api.example.test",
					GITHUB_SERVER_URL: "https://github.example.test",
					GITHUB_REPOSITORY: "org/repo",
					GITHUB_RUN_ID: "999",
					GITHUB_EVENT_NAME: "issue_comment",
					GITHUB_EVENT_PATH: eventPath,
					GITHUB_OUTPUT: outputPath,
					INPUT_AUTO_REVIEW: "false",
					INPUT_TIMEOUT_MINUTES: "25",
				},
				fetchFn: fakeFetch,
				logger,
				now: () => new Date(1_000_900),
			});

			expect(warnings).toEqual([]);
			expect(result).toMatchObject({
				run: true,
				prNumber: 42,
				headSha: HEAD_SHA,
				baseSha: BASE_SHA,
				baseRef: "main",
				commentId: 555,
				checkRunId: 8888,
				softDeadline: 2000,
				deadline: 2500,
			});

			const outputText = readFileSync(outputPath, "utf8");
			expect(outputText).toContain("run=true\n");
			expect(outputText).toContain("pr_number=42\n");
			expect(outputText).toContain(`head_sha=${HEAD_SHA}\n`);
			expect(outputText).toContain(`base_sha=${BASE_SHA}\n`);
			expect(outputText).toContain("base_ref=main\n");
			expect(outputText).toContain("comment_id=555\n");
			expect(outputText).toContain("check_run_id=8888\n");
			// 25 minutes from second 1000: the soft limit is at two thirds.
			expect(outputText).toContain("soft_deadline=2000\n");
			expect(outputText).toContain("\ndeadline=2500\n");

			const reactionCall = calls.find((c) => c.url.endsWith("/reactions"));
			expect(reactionCall?.body).toEqual({ content: "eyes" });

			const checkCall = calls.find((c) => c.url.endsWith("/check-runs"));
			expect(checkCall?.body).toEqual({
				name: "OpenROAD Review",
				head_sha: HEAD_SHA,
				status: "in_progress",
				details_url: "https://github.example.test/org/repo/actions/runs/999",
			});
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("treats reaction and check-run failures as non-fatal warnings", async () => {
		const dir = mkdtempSync(join(tmpdir(), "or-gate-warn-"));
		try {
			const eventPath = join(dir, "event.json");
			const outputPath = join(dir, "github-output.txt");
			writeFileSync(
				eventPath,
				JSON.stringify({
					action: "created",
					issue: { number: 12, state: "open", pull_request: {} },
					comment: { id: 77, body: "/review", user: { login: "alice", type: "User" } },
				}),
			);
			writeFileSync(outputPath, "");

			const fakeFetch: FetchFn = async (url) => {
				if (url.endsWith("/collaborators/alice/permission")) return jsonResponse({ permission: "admin" });
				if (url.endsWith("/pulls/12")) return jsonResponse({ number: 12, state: "open", head: { sha: "abc" } });
				return jsonResponse({ message: "forbidden" }, 403);
			};

			const { logger, warnings } = makeLogger();
			const result = await runGate({
				env: {
					GH_TOKEN: "tok",
					GITHUB_REPOSITORY: "org/repo",
					GITHUB_EVENT_NAME: "issue_comment",
					GITHUB_EVENT_PATH: eventPath,
					GITHUB_OUTPUT: outputPath,
					INPUT_TIMEOUT_MINUTES: "25",
				},
				fetchFn: fakeFetch,
				logger,
			});

			expect(result.run).toBe(true);
			expect(result.checkRunId).toBeUndefined();
			expect(warnings).toHaveLength(2);
			expect(readFileSync(outputPath, "utf8")).toContain("run=true\n");
			expect(readFileSync(outputPath, "utf8")).toContain("check_run_id=\n");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("explicit INPUT_PR_NUMBER always resolves and outputs head_sha", async () => {
		const dir = mkdtempSync(join(tmpdir(), "or-gate-explicit-"));
		try {
			const outputPath = join(dir, "github-output.txt");
			writeFileSync(outputPath, "");
			const sha = "a".repeat(40);
			const fakeFetch: FetchFn = async (url) => {
				if (url.endsWith("/pulls/99")) return jsonResponse({ number: 99, state: "open", head: { sha } });
				if (url.endsWith("/check-runs")) return jsonResponse({ id: 4242 }, 201);
				return jsonResponse({ message: "unexpected" }, 404);
			};
			const { logger, warnings } = makeLogger();
			const result = await runGate({
				env: {
					GH_TOKEN: "tok",
					GITHUB_REPOSITORY: "org/repo",
					GITHUB_EVENT_NAME: "workflow_dispatch",
					INPUT_PR_NUMBER: "99",
					INPUT_TIMEOUT_MINUTES: "25",
					GITHUB_OUTPUT: outputPath,
				},
				fetchFn: fakeFetch,
				logger,
			});
			expect(warnings).toEqual([]);
			expect(result).toMatchObject({ run: true, prNumber: 99, headSha: sha, checkRunId: 4242 });
			const out = readFileSync(outputPath, "utf8");
			expect(out).toContain("run=true\n");
			expect(out).toContain("pr_number=99\n");
			expect(out).toContain(`head_sha=${sha}\n`);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("rejects a timeout_minutes that is not a positive integer", async () => {
		for (const value of ["", "0", "2.5", "soon"]) {
			const run = runGate({
				env: { GITHUB_REPOSITORY: "org/repo", INPUT_PR_NUMBER: "42", INPUT_TIMEOUT_MINUTES: value },
				fetchFn: async () => jsonResponse({ number: 42, state: "open", head: { sha: "cafe" } }),
				logger: makeLogger().logger,
			});
			await expect(run).rejects.toThrow("timeout_minutes must be a positive integer");
		}
	});

	test("does not create a check run for pull_request_target, whose job already shows on the PR", async () => {
		const dir = mkdtempSync(join(tmpdir(), "or-gate-prt-"));
		try {
			const eventPath = join(dir, "event.json");
			const outputPath = join(dir, "github-output.txt");
			writeFileSync(
				eventPath,
				JSON.stringify({
					action: "opened",
					pull_request: { number: 77, state: "open", draft: false, user: { login: "alice", type: "User" } },
				}),
			);
			writeFileSync(outputPath, "");
			const calls: RecordedRequest[] = [];
			const fakeFetch: FetchFn = async (url, init) => {
				calls.push({ method: init?.method ?? "GET", url, body: undefined });
				if (url.includes("/collaborators/")) return jsonResponse({ permission: "write" });
				if (/\/pulls\/\d+$/.test(url)) {
					return jsonResponse({ number: 1, state: "open", head: { sha: "cafe" } });
				}
				if (url.endsWith("/check-runs")) return jsonResponse({ id: 1 }, 201);
				return jsonResponse({ message: "unexpected" }, 404);
			};
			const { logger, warnings } = makeLogger();
			const result = await runGate({
				env: {
					GH_TOKEN: "tok",
					GITHUB_REPOSITORY: "org/repo",
					GITHUB_EVENT_NAME: "pull_request_target",
					GITHUB_EVENT_PATH: eventPath,
					GITHUB_OUTPUT: outputPath,
					INPUT_AUTO_REVIEW: "true",
					INPUT_TIMEOUT_MINUTES: "25",
				},
				fetchFn: fakeFetch,
				logger,
			});
			expect(warnings).toEqual([]);
			expect(result.run).toBe(true);
			expect(result.checkRunId).toBeUndefined();
			expect(calls.some((c) => c.url.endsWith("/check-runs"))).toBe(false);
			expect(readFileSync(outputPath, "utf8")).toContain("check_run_id=\n");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("runPreflight", () => {
	async function preflight(
		eventName: string,
		payload: GitHubEventPayload,
		opts: { autoReview?: string; perm?: CollaboratorPermission | null } = {},
	) {
		const dir = mkdtempSync(join(tmpdir(), "or-preflight-test-"));
		try {
			const eventPath = join(dir, "event.json");
			const outputPath = join(dir, "github-output.txt");
			writeFileSync(eventPath, JSON.stringify(payload));
			writeFileSync(outputPath, "");
			const calls: string[] = [];
			const { logger } = makeLogger();
			const result = await runPreflight({
				env: {
					GH_TOKEN: "tok",
					GITHUB_REPOSITORY: "org/repo",
					GITHUB_EVENT_NAME: eventName,
					GITHUB_EVENT_PATH: eventPath,
					GITHUB_OUTPUT: outputPath,
					INPUT_AUTO_REVIEW: opts.autoReview ?? "false",
				},
				fetchFn: async (url) => {
					calls.push(url);
					if (url.includes("/collaborators/") && url.endsWith("/permission")) {
						return opts.perm ? jsonResponse(opts.perm) : jsonResponse({ message: "not found" }, 404);
					}
					return jsonResponse({ message: "unexpected" }, 500);
				},
				logger,
			});
			return { result, output: readFileSync(outputPath, "utf8"), calls };
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}

	const commentEvent = (body: string, user = { login: "alice", type: "User" }): GitHubEventPayload => ({
		action: "created",
		issue: { number: 42, state: "open", pull_request: {} },
		comment: { id: 555, body, user },
	});

	test("accepts /review with leading whitespace, blank lines, and mixed case for writers without side effects", async () => {
		for (const body of ["/review", "  /review", "\n\n  /REVIEW\r\nfollow-up note"]) {
			const { result, output, calls } = await preflight("issue_comment", commentEvent(body), {
				perm: { permission: "write" },
			});
			expect(result.run).toBe(true);
			expect(output).toBe("run=true\n");
			expect(calls).toEqual(["https://api.github.com/repos/org/repo/collaborators/alice/permission"]);
		}
	});

	test("rejects prefix lookalikes, extra args, and unauthorized commenters", async () => {
		for (const body of ["/reviewing this now", "/review please", "/review extra"]) {
			const { result, output, calls } = await preflight("issue_comment", commentEvent(body), {
				perm: { permission: "admin" },
			});
			expect(result.run).toBe(false);
			expect(output).toBe("run=false\n");
			expect(calls).toEqual([]);
		}

		const reader = await preflight("issue_comment", commentEvent("/review", { login: "bob", type: "User" }), {
			perm: { permission: "read" },
		});
		expect(reader.result.run).toBe(false);
		expect(reader.output).toBe("run=false\n");
		expect(reader.calls).toEqual(["https://api.github.com/repos/org/repo/collaborators/bob/permission"]);

		const outsider = await preflight("issue_comment", commentEvent("/review", { login: "eve", type: "User" }), {
			perm: null,
		});
		expect(outsider.result.run).toBe(false);
		expect(outsider.output).toBe("run=false\n");
	});

	test("passes non-draft pull_request_target without API calls when auto_review is enabled", async () => {
		const { result, output, calls } = await preflight(
			"pull_request_target",
			{
				action: "opened",
				pull_request: { number: 77, state: "open", draft: false, user: { login: "fork-user", type: "User" } },
			},
			{ autoReview: "true" },
		);
		expect(result.run).toBe(true);
		expect(output).toBe("run=true\n");
		expect(calls).toEqual([]);
	});

	test("CLI preflight subcommand runs without node_modules and ignores ambient INPUT_PR_NUMBER", () => {
		const dir = mkdtempSync(join(tmpdir(), "or-preflight-cli-"));
		try {
			const eventPath = join(dir, "event.json");
			const outputPath = join(dir, "github-output.txt");
			writeFileSync(eventPath, JSON.stringify(commentEvent("/reviewing this")));
			writeFileSync(outputPath, "");
			const srcDir = join(dir, "src", "action");
			mkdirSync(srcDir, { recursive: true });
			for (const f of ["main.ts", "gate.ts", "github.ts"]) {
				writeFileSync(join(srcDir, f), readFileSync(join(import.meta.dir, "../src/action", f)));
			}
			const proc = Bun.spawnSync([process.execPath, "--no-install", join(srcDir, "main.ts"), "preflight"], {
				cwd: dir,
				env: {
					PATH: process.env.PATH ?? "",
					GITHUB_REPOSITORY: "org/repo",
					GITHUB_EVENT_NAME: "issue_comment",
					GITHUB_EVENT_PATH: eventPath,
					GITHUB_OUTPUT: outputPath,
					// Ambient runner env var must not bypass comment syntax validation in preflight.
					INPUT_PR_NUMBER: "99",
					GH_TOKEN: "",
				},
				stdout: "pipe",
				stderr: "pipe",
			});
			expect(proc.exitCode).toBe(0);
			expect(readFileSync(outputPath, "utf8")).toBe("run=false\n");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("check-run formatting", () => {
	test("formats titles for bugs, questions, clean reviews, and incomplete runs", () => {
		expect(
			formatCheckRunTitle("success", makeRunResult([makeFinding("F1", "bug"), makeFinding("F2", "bug"), makeFinding("F3", "question")])),
		).toBe("2 bugs, 1 question");
		expect(formatCheckRunTitle("success", makeRunResult([makeFinding("F1", "bug")]))).toBe("1 bug");
		expect(formatCheckRunTitle("success", makeRunResult([makeFinding("F1", "question"), makeFinding("F2", "question")]))).toBe(
			"2 questions",
		);
		expect(formatCheckRunTitle("success", makeRunResult([]))).toBe("No correctness findings");
		expect(formatCheckRunTitle("failure", makeRunResult([]))).toBe("Review did not complete");
		expect(formatCheckRunTitle("cancelled", undefined)).toBe("Review did not complete");
		expect(formatCheckRunTitle("timed_out", undefined)).toBe("Review timed out");
		expect(formatCheckRunTitle("success", undefined)).toBe("Review did not complete");
		expect(
			formatCheckRunTitle("success", {
				...makeRunResult([]),
				usage: [
					{ ...makeRunResult([]).usage[0]!, stage: "review-neon" },
					{ ...makeRunResult([]).usage[0]!, stage: "review-hydrogen", error: "503" },
				],
			}),
		).toBe("Incomplete: No correctness findings");
	});

	test("formats summary with counts, model, cost, and review link", () => {
		const summary = formatCheckRunSummary("success", makeRunResult([makeFinding("F1", "bug")], 2.5), {
			review_id: 100,
			node_id: "PRR_new",
			url: "https://github.com/org/repo/pull/42#pullrequestreview-100",
			inline_count: 1,
		});
		expect(summary).toContain("1 bug, 0 questions");
		expect(summary).toContain("google/gemini-4-neon");
		expect(summary).toContain("$2.50");
		expect(summary).toContain("https://github.com/org/repo/pull/42#pullrequestreview-100");
		expect(summary).not.toContain("Merge assessment");

		const assessed = formatCheckRunSummary("success", {
			...makeRunResult([], 1),
			merge_assessment: { verdict: "auto-merge", risk: "low", rationale: "Tests only." },
		});
		expect(assessed).toContain("- **Merge assessment:** auto-merge (risk: low)");

		const reviewUrl = "https://github.com/org/repo/pull/42#pullrequestreview-100";
		const multiSummary = formatCheckRunSummary(
			"success",
			{
				...makeRunResult([makeFinding("F1", "bug")], 2.5),
				usage: [
					{ ...makeRunResult([], 1).usage[0]!, stage: "review-neon", model: "google/gemini-4-neon" },
					{ ...makeRunResult([], 1).usage[0]!, stage: "review-helium", model: "google/gemini-helium" },
					{ ...makeRunResult([], 1).usage[0]!, stage: "review-hydrogen", model: "google/gemini-4-hydrogen", error: "503" },
				],
			},
			{
				review_id: 100,
				node_id: "PRR_new",
				url: reviewUrl,
				inline_count: 1,
			},
		);
		expect(multiSummary).toContain("google/gemini-4-neon");
		expect(multiSummary).toContain("google/gemini-helium");
		expect(multiSummary).toContain("google/gemini-4-hydrogen");
		expect(multiSummary).toContain("review-hydrogen");
		expect(multiSummary).toContain("503");
		const reviewPos = multiSummary.indexOf(reviewUrl);
		const incompletePos = multiSummary.indexOf("Incomplete stages");
		expect(reviewPos).toBeGreaterThanOrEqual(0);
		expect(incompletePos).toBeGreaterThan(reviewPos);
	});
});

describe("finalize minimization selection and runFinalize", () => {
	test("selectOutdatedBotNodeIds picks only marked, non-minimized, non-current reviews and comments", () => {
		const reviews: ReviewNode[] = [
			{
				id: "PRR_old_bot",
				databaseId: 10,
				body: `Old review\n${REVIEW_MARKER}`,
				viewerDidAuthor: true,
				isMinimized: false,
				comments: [
					{ id: "PRRC_old_1", body: `Inline 1\n${REVIEW_MARKER}`, isMinimized: false, viewerDidAuthor: true },
					{ id: "PRRC_old_already", body: `Inline 2\n${REVIEW_MARKER}`, isMinimized: true, viewerDidAuthor: true },
					{ id: "PRRC_human_reply", body: "Human reply without marker", isMinimized: false },
				],
			},
			{
				id: "PRR_old_already_min",
				databaseId: 11,
				body: `Already minimized\n${REVIEW_MARKER}`,
				viewerDidAuthor: true,
				isMinimized: true,
				comments: [{ id: "PRRC_old_3", body: `Still open\n${REVIEW_MARKER}`, isMinimized: false, viewerDidAuthor: true }],
			},
			{
				id: "PRR_human_quoting_marker",
				databaseId: 13,
				body: `I pasted the marker\n${REVIEW_MARKER}`,
				isMinimized: false,
				comments: [{ id: "PRRC_human_marker", body: `Me too\n${REVIEW_MARKER}`, isMinimized: false }],
			},
			{
				id: "PRR_human",
				databaseId: 12,
				body: "Human review LGTM",
				isMinimized: false,
				comments: [{ id: "PRRC_human_1", body: "Nit: rename variable", isMinimized: false }],
			},
			{
				id: "PRR_current",
				databaseId: 20,
				body: `Current review\n${REVIEW_MARKER}`,
				viewerDidAuthor: true,
				isMinimized: false,
				comments: [{ id: "PRRC_current_1", body: `Current inline\n${REVIEW_MARKER}`, isMinimized: false, viewerDidAuthor: true }],
			},
		];

		expect(selectOutdatedBotNodeIds(reviews, { reviewId: 20, nodeId: "PRR_current" })).toEqual([
			"PRR_old_bot",
			"PRRC_old_1",
			"PRRC_old_3",
		]);

		// Also matches current review by databaseId alone if nodeId is absent
		expect(selectOutdatedBotNodeIds(reviews, { reviewId: 20 })).toEqual([
			"PRR_old_bot",
			"PRRC_old_1",
			"PRRC_old_3",
		]);
	});

	test("runFinalize updates check run (neutral), reacts rocket, and minimizes outdated bot reviews on success", async () => {
		const home = mkdtempSync(join(tmpdir(), "or-finalize-test-"));
		try {
			const runDir = join(home, "runs", "pr-42", "222222222222-20261208-100000");
			mkdirSync(runDir, { recursive: true });
			writeFileSync(
				join(runDir, "findings.json"),
				JSON.stringify(makeRunResult([makeFinding("F1", "bug"), makeFinding("F2", "question")], 1.5)),
			);
			writeFileSync(
				join(runDir, "posted.json"),
				JSON.stringify({
					review_id: 200,
					node_id: "PRR_current",
					url: "https://github.com/org/repo/pull/42#pullrequestreview-200",
					inline_count: 1,
				}),
			);

			expect(findLatestRunDir(home, 42)).toBe(runDir);

			const minimized: string[] = [];
			const calls: RecordedRequest[] = [];
			const fakeFetch: FetchFn = async (url, init) => {
				const method = init?.method ?? "GET";
				const body = init?.body ? JSON.parse(String(init.body)) : undefined;
				calls.push({ method, url, body });

				if (url.endsWith("/check-runs/8888") && method === "PATCH") {
					return jsonResponse({ id: 8888 });
				}
				if (url.endsWith("/issues/comments/555/reactions") && method === "POST") {
					return jsonResponse({ id: 2, content: "rocket" }, 201);
				}
				if (url === "https://api.example.test/graphql") {
					const q = String((body as { query?: string })?.query ?? "");
					if (q.includes("reviews(")) {
						return jsonResponse({
							data: {
								repository: {
									pullRequest: {
										reviews: {
											pageInfo: { hasNextPage: false, endCursor: null },
											nodes: [
												{
													id: "PRR_old",
													databaseId: 100,
													body: `Old\n${REVIEW_MARKER}`,
													viewerDidAuthor: true,
													isMinimized: false,
													comments: {
														nodes: [{ id: "PRRC_old", body: `Old inline\n${REVIEW_MARKER}`, isMinimized: false, viewerDidAuthor: true }],
													},
												},
												{
													id: "PRR_current",
													databaseId: 200,
													body: `New\n${REVIEW_MARKER}`,
													viewerDidAuthor: true,
													isMinimized: false,
													comments: {
														nodes: [{ id: "PRRC_new", body: `New inline\n${REVIEW_MARKER}`, isMinimized: false, viewerDidAuthor: true }],
													},
												},
											],
										},
									},
								},
							},
						});
					}
					if (q.includes("minimizeComment")) {
						const vars = (body as { variables?: { subjectId?: string } }).variables;
						if (vars?.subjectId) minimized.push(vars.subjectId);
						return jsonResponse({ data: { minimizeComment: { minimizedComment: { isMinimized: true } } } });
					}
				}
				return jsonResponse({ message: "unexpected" }, 404);
			};

			const { logger, warnings } = makeLogger();
			const finalize = () => runFinalize({
				env: {
					GH_TOKEN: "tok",
					GITHUB_API_URL: "https://api.example.test",
					GITHUB_GRAPHQL_URL: "https://api.example.test/graphql",
					GITHUB_REPOSITORY: "org/repo",
					REVIEW_OUTCOME: "success",
					INPUT_POST: "true",
					PR_NUMBER: "42",
					COMMENT_ID: "555",
					CHECK_RUN_ID: "8888",
					OPENROAD_REVIEW_HOME: home,
				},
				fetchFn: fakeFetch,
				logger,
				now: () => new Date("2026-12-08T10:06:00Z"),
			});
			const summary = await finalize();

			expect(warnings).toEqual([]);
			expect(summary.checkRunUpdated).toBe(true);
			expect(summary.reactionAdded).toBe("rocket");
			expect(summary.minimizedIds).toEqual(["PRR_old", "PRRC_old"]);
			expect(minimized).toEqual(["PRR_old", "PRRC_old"]);

			const patchCall = calls.find((c) => c.method === "PATCH");
			expect(patchCall?.body).toMatchObject({
				status: "completed",
				conclusion: "neutral",
				completed_at: "2026-12-08T10:06:00.000Z",
				output: {
					title: "1 bug, 1 question",
				},
			});
			const reactCall = calls.find((c) => c.url.endsWith("/reactions"));
			expect(reactCall?.body).toEqual({ content: "rocket" });

			// An incomplete review (stopped early or failed stage) leaves earlier reviews visible.
			writeFileSync(join(runDir, "findings.json"), JSON.stringify({ ...makeRunResult([makeFinding("F1", "bug")], 1.5), stopped_early: true }));
			minimized.length = 0;
			const early = await finalize();
			expect(early.reactionAdded).toBe("rocket");
			expect(early.minimizedIds).toEqual([]);
			expect(minimized).toEqual([]);
			expect(warnings).toEqual([]);

			const baseResult = makeRunResult([makeFinding("F1", "bug")], 1.5);
			writeFileSync(
				join(runDir, "findings.json"),
				JSON.stringify({
					...baseResult,
					usage: [baseResult.usage[0]!, { ...baseResult.usage[0]!, stage: "review-hydrogen", error: "503" }],
				}),
			);
			const partialFail = await finalize();
			expect(partialFail.reactionAdded).toBe("rocket");
			expect(partialFail.minimizedIds).toEqual([]);
			expect(minimized).toEqual([]);
			expect(warnings).toEqual([]);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	test("runFinalize reacts confused, completes neutral check run, and skips minimization on failure", async () => {
		const calls: RecordedRequest[] = [];
		const fakeFetch: FetchFn = async (url, init) => {
			const method = init?.method ?? "GET";
			const body = init?.body ? JSON.parse(String(init.body)) : undefined;
			calls.push({ method, url, body });
			return jsonResponse({ ok: true });
		};

		const { logger, warnings } = makeLogger();
		const summary = await runFinalize({
			env: {
				GH_TOKEN: "tok",
				GITHUB_REPOSITORY: "org/repo",
				REVIEW_OUTCOME: "failure",
				INPUT_POST: "true",
				PR_NUMBER: "42",
				COMMENT_ID: "555",
				CHECK_RUN_ID: "8888",
				OPENROAD_REVIEW_HOME: "/nonexistent/path",
			},
			fetchFn: fakeFetch,
			logger,
		});

		expect(warnings).toEqual([]);
		expect(summary.checkRunUpdated).toBe(true);
		expect(summary.reactionAdded).toBe("confused");
		expect(summary.minimizedIds).toEqual([]);
		expect(calls.some((c) => c.url.includes("graphql"))).toBe(false);

		const patchCall = calls.find((c) => c.method === "PATCH");
		expect(patchCall?.body).toMatchObject({
			conclusion: "neutral",
			output: { title: "Review did not complete" },
		});
		const reactCall = calls.find((c) => c.url.endsWith("/reactions"));
		expect(reactCall?.body).toEqual({ content: "confused" });
	});

	test("reviewStatus separates timeouts from failures and from cancelled runs", () => {
		const run = { reviewOutcome: "skipped", reviewTimedOut: false, checkoutOutcome: "success", pastDeadline: true };
		expect(reviewStatus({ ...run, reviewOutcome: "success" })).toBe("success");
		expect(reviewStatus({ ...run, reviewOutcome: "failure", reviewTimedOut: true })).toBe("timed_out");
		expect(reviewStatus({ ...run, reviewOutcome: "failure" })).toBe("failure");
		// Cancelled just before the deadline, finalized just after it.
		expect(reviewStatus({ ...run, reviewOutcome: "cancelled" })).toBe("cancelled");
		// The review step never ran because the checkout failed, hung, or was cancelled.
		expect(reviewStatus({ ...run, checkoutOutcome: "failure" })).toBe("failure");
		expect(reviewStatus({ ...run, checkoutOutcome: "cancelled" })).toBe("timed_out");
		expect(reviewStatus({ ...run, checkoutOutcome: "cancelled", pastDeadline: false })).toBe("cancelled");
	});

	/** Finalize env of an automatic run: no triggering comment and no check run. */
	const autoRunEnv = {
		GH_TOKEN: "tok",
		GITHUB_API_URL: "https://api.example.test",
		GITHUB_REPOSITORY: "org/repo",
		GITHUB_RUN_ID: "999",
		INPUT_POST: "true",
		INPUT_TIMEOUT_MINUTES: "30",
		PR_NUMBER: "42",
		HEAD_SHA: "9d8aaef39d04749a9a64054d0f4d692dc6dfedb1",
		COMMENT_ID: "",
		CHECK_RUN_ID: "",
		CHECKOUT_OUTCOME: "success",
		REVIEW_OUTCOME: "failure",
		REVIEW_TIMED_OUT: "true",
		DEADLINE: "1000",
		OPENROAD_REVIEW_HOME: "/nonexistent/path",
	};

	async function finalizeAutoRun(env: Record<string, string> = {}, failures = 0) {
		const calls: RecordedRequest[] = [];
		const sleeps: number[] = [];
		const { logger, warnings } = makeLogger();
		const summary = await runFinalize({
			env: { ...autoRunEnv, ...env },
			fetchFn: async (url, init) => {
				calls.push({ method: init?.method ?? "GET", url, body: JSON.parse(String(init?.body)) });
				return calls.length <= failures ? jsonResponse({ message: "bad gateway" }, 502) : jsonResponse({ id: 1 });
			},
			logger,
			now: () => new Date(1_000_000),
			sleep: async (ms) => {
				sleeps.push(ms);
			},
		});
		return { summary, calls, sleeps, warnings };
	}

	test("runFinalize posts a timeout notice for an automatic run", async () => {
		const { summary, calls, warnings } = await finalizeAutoRun();
		expect(warnings).toEqual([]);
		expect(summary.noticePosted).toBe(true);
		expect(calls).toHaveLength(1);
		expect(calls[0]).toMatchObject({
			method: "POST",
			url: "https://api.example.test/repos/org/repo/pulls/42/reviews",
			body: { event: "COMMENT" },
		});
		// GitHub can refuse a commit that a force-push removed from the PR.
		expect(calls[0]!.body).not.toHaveProperty("commit_id");
		const { body } = calls[0]!.body as { body: string };
		expect(body).toContain("Review timed out");
		expect(body).toContain("9d8aaef39d04 did not finish within the 30-minute limit");
		expect(body).toContain("https://github.com/org/repo/actions/runs/999");
		// The marker lets the next successful review minimize the notice.
		expect(body).toContain(REVIEW_MARKER);
	});

	test("runFinalize posts a timeout notice when the job limit stopped a checkout that hung", async () => {
		const hung = { REVIEW_OUTCOME: "skipped", REVIEW_TIMED_OUT: "", CHECKOUT_OUTCOME: "cancelled" };
		const { calls } = await finalizeAutoRun(hung);
		expect((calls[0]!.body as { body: string }).body).toContain("Review timed out");
		expect((await finalizeAutoRun({ ...hung, DEADLINE: "1001" })).calls).toEqual([]);
	});

	test("runFinalize applies the same millisecond deadline boundary and keeps real checkout failures as failures", async () => {
		const runAt = async (nowMs: number, env: Record<string, string>) => {
			const calls: RecordedRequest[] = [];
			const { logger } = makeLogger();
			await runFinalize({
				env: { ...autoRunEnv, DEADLINE: "1000", REVIEW_OUTCOME: "skipped", REVIEW_TIMED_OUT: "", ...env },
				fetchFn: async (url, init) => {
					calls.push({ method: init?.method ?? "GET", url, body: JSON.parse(String(init?.body)) });
					return jsonResponse({ id: 1 });
				},
				logger,
				now: () => new Date(nowMs),
			});
			return calls;
		};
		// Cancelled checkout: before deadline (above, 1s left, inside last second) is cancelled (no notice);
		// at zero and past deadline is timed_out.
		for (const nowMs of [940_000, 999_000, 999_500, 999_999]) {
			expect(await runAt(nowMs, { CHECKOUT_OUTCOME: "cancelled" })).toEqual([]);
		}
		for (const nowMs of [1_000_000, 1_000_001, 1_005_000]) {
			const calls = await runAt(nowMs, { CHECKOUT_OUTCOME: "cancelled" });
			expect((calls[0]!.body as { body: string }).body).toContain("Review timed out");
		}
		// Real checkout failure with time left (and even at/after deadline) stays a failure, not a timeout.
		for (const nowMs of [940_000, 999_000, 999_500, 1_000_000, 1_005_000]) {
			const calls = await runAt(nowMs, { CHECKOUT_OUTCOME: "failure" });
			expect((calls[0]!.body as { body: string }).body).toContain("Review did not complete");
		}
	});

	test("runFinalize posts a failure notice when the review or the checkout fails", async () => {
		const failures: Record<string, string>[] = [
			{ REVIEW_TIMED_OUT: "" },
			{ REVIEW_TIMED_OUT: "", REVIEW_OUTCOME: "skipped", CHECKOUT_OUTCOME: "failure" },
		];
		for (const env of failures) {
			const { calls } = await finalizeAutoRun(env);
			expect((calls[0]!.body as { body: string }).body).toContain("Review did not complete");
		}
	});

	test("runFinalize reports a timed-out /review on the check run, the comment, and the pull request", async () => {
		const { calls } = await finalizeAutoRun({ COMMENT_ID: "555", CHECK_RUN_ID: "8888" });
		expect(calls.map((c) => c.url.replace("https://api.example.test/repos/org/repo", ""))).toEqual([
			"/check-runs/8888",
			"/issues/comments/555/reactions",
			"/pulls/42/reviews",
		]);
		expect(calls[0]!.body).toMatchObject({ conclusion: "neutral", output: { title: "Review timed out" } });
		expect(calls[1]!.body).toEqual({ content: "confused" });
	});

	test("runFinalize retries the notice and gives up after three attempts", async () => {
		const recovered = await finalizeAutoRun({}, 2);
		expect(recovered.summary.noticePosted).toBe(true);
		expect(recovered.sleeps).toEqual([10_000, 20_000]);

		const lost = await finalizeAutoRun({}, 3);
		expect(lost.summary.noticePosted).toBe(false);
		expect(lost.calls).toHaveLength(3);
		expect(lost.warnings).toHaveLength(3);
	});

	test("runFinalize posts no notice for a replaced run, a dry run, or a review that was already posted", async () => {
		expect((await finalizeAutoRun({ REVIEW_OUTCOME: "cancelled", REVIEW_TIMED_OUT: "" })).calls).toEqual([]);
		expect((await finalizeAutoRun({ INPUT_POST: "false" })).calls).toEqual([]);
		expect((await finalizeAutoRun({ INPUT_POST: "TRUE" })).calls).toEqual([]);

		const home = mkdtempSync(join(tmpdir(), "or-finalize-posted-"));
		try {
			const runDir = join(home, "runs", "pr-42", "9d8aaef39d04-20261220-084300");
			mkdirSync(runDir, { recursive: true });
			writeFileSync(join(runDir, "posted.json"), JSON.stringify({ review_id: 200 }));
			const { calls } = await finalizeAutoRun({ OPENROAD_REVIEW_HOME: home });
			expect(calls).toEqual([]);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});
});
