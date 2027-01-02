/** Checks workflow and action YAML invariants: job gating conditions, concurrency ordering, and timeout limits. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_REVIEW_MODELS } from "../src/cli/config.ts";

interface Step {
	id?: string;
	name?: string;
	run?: string;
	with?: Record<string, unknown>;
	env?: Record<string, string>;
}

function readYaml<T>(path: string): T {
	return Bun.YAML.parse(readFileSync(join(import.meta.dir, "..", path), "utf8")) as T;
}

const action = readYaml<{ inputs: Record<string, { default: string }>; runs: { steps: Step[] } }>("action.yml");
const reviewStep = action.runs.steps.find((s) => s.id === "review")!;

/** Minutes the job keeps for setup and for posting the notice. */
const RESERVE_MINUTES = 5;
/** The App token that posts the notice expires after one hour. */
const APP_TOKEN_MAX_JOB_MINUTES = 55;

describe("job limits leave time to post the timeout notice", () => {
	const limit = Number(action.inputs.timeout_minutes!.default);

	test("the review may take 45 minutes", () => {
		expect(limit).toBe(45);
	});

	test.each([".github/workflows/pr-review.yml", ".github/workflows/review.yml"])("%s", (path) => {
		const { jobs } = readYaml<{ jobs: { review: { "timeout-minutes": number; steps: Step[] } } }>(path);
		// Both jobs use the action's default.
		expect(jobs.review.steps.find((s) => s.id === "review")!.with).not.toHaveProperty("timeout_minutes");
		expect(jobs.review["timeout-minutes"] - limit).toBeGreaterThanOrEqual(RESERVE_MINUTES);
		expect(jobs.review["timeout-minutes"]).toBeLessThanOrEqual(APP_TOKEN_MAX_JOB_MINUTES);
	});

	test("documented callers", () => {
		const examples = [...readFileSync(join(import.meta.dir, "../docs/ci.md"), "utf8").matchAll(/^ {4}timeout-minutes: (\d+)$/gm)];
		expect(examples.length).toBe(2);
		for (const [, minutes] of examples) {
			expect(Number(minutes) - limit).toBeGreaterThanOrEqual(RESERVE_MINUTES);
			expect(Number(minutes)).toBeLessThanOrEqual(APP_TOKEN_MAX_JOB_MINUTES);
		}
	});
});

/** Evaluates a GitHub Actions job `if:` expression against a mock workflow context. */
function evalActionsIf(
	expr: string,
	ctx: {
		inputs?: { pr_number?: string; auto_review?: boolean };
		github?: {
			event_name?: string;
			event?: {
				action?: string;
				pull_request?: { draft?: boolean };
				issue?: { pull_request?: unknown; state?: string };
				comment?: { body?: string; user?: { type?: string } };
			};
		};
		needs?: { gate?: { result: "success" | "failure" | "cancelled" | "skipped"; outputs?: { run?: string } } };
	},
): boolean {
	const gateResult = ctx.needs?.gate?.result ?? "skipped";
	const hasStatusFn = /\b(?:always|success|failure|cancelled)\s*\(/.test(expr);
	// GitHub Actions implicitly wraps `if:` in `success()` when no status-check function is used.
	if (ctx.needs && !hasStatusFn && gateResult !== "success") return false;

	const contains = (haystack: unknown, needle: unknown): boolean => {
		if (Array.isArray(haystack)) {
			return haystack.some((item) => String(item).toLowerCase() === String(needle).toLowerCase());
		}
		return String(haystack ?? "").toLowerCase().includes(String(needle ?? "").toLowerCase());
	};
	const fromJSON = (s: string) => JSON.parse(s);
	const failure = () => gateResult === "failure";
	const cancelled = () => gateResult === "cancelled";
	const success = () => gateResult === "success";
	const always = () => true;

	const safeGithub = {
		event_name: ctx.github?.event_name ?? "",
		event: {
			action: ctx.github?.event?.action ?? "",
			pull_request: ctx.github?.event?.pull_request ?? {},
			issue: ctx.github?.event?.issue ?? {},
			comment: {
				body: ctx.github?.event?.comment?.body ?? "",
				user: ctx.github?.event?.comment?.user ?? {},
			},
		},
	};
	const safeInputs = { pr_number: "", auto_review: true, ...ctx.inputs };
	const safeNeeds = { gate: { result: gateResult, outputs: { run: "", ...ctx.needs?.gate?.outputs } } };
	const fn = new Function(
		"inputs",
		"github",
		"needs",
		"contains",
		"fromJSON",
		"failure",
		"cancelled",
		"success",
		"always",
		`return Boolean(${expr});`,
	);
	return fn(safeInputs, safeGithub, safeNeeds, contains, fromJSON, failure, cancelled, success, always) as boolean;
}

describe("workflows gate /review before cancelling an in-progress review", () => {
	test.each([".github/workflows/pr-review.yml", ".github/workflows/review.yml"])("%s", (path) => {
		const { jobs } = readYaml<{
			jobs: {
				gate: {
					if: string;
					concurrency?: unknown;
					outputs: Record<string, string>;
					steps: Step[];
				};
				review: {
					needs: string;
					if: string;
					concurrency: { group: string; "cancel-in-progress": boolean };
				};
			};
		}>(path);
		expect(jobs.gate.concurrency).toBeUndefined();
		expect(jobs.gate.outputs.run).toBe("${{ steps.preflight.outputs.run }}");
		const preflight = jobs.gate.steps.find((s) => s.id === "preflight")!;
		expect(preflight.run).toBe("bun --no-install src/action/main.ts preflight");
		expect(jobs.gate.steps.some((s) => s.run?.includes("bun install"))).toBe(false);
		expect(jobs.review.needs).toBe("gate");
		expect(jobs.review.concurrency["cancel-in-progress"]).toBe(true);

		const commentCtx = (
			body: string,
			overrides?: { state?: string; userType?: string; action?: string; pr?: unknown; prNumber?: string },
		) => ({
			inputs: { pr_number: overrides?.prNumber ?? "", auto_review: true },
			github: {
				event_name: "issue_comment",
				event: {
					action: overrides?.action ?? "created",
					issue: { pull_request: overrides?.pr === undefined ? {} : overrides.pr, state: overrides?.state ?? "open" },
					comment: { body, user: { type: overrides?.userType ?? "User" } },
				},
			},
		});

		if (path === ".github/workflows/pr-review.yml") {
			const prCtx = (action: string, draft = false, autoReview = true, eventName = "pull_request_target") => ({
				inputs: { pr_number: "", auto_review: autoReview },
				github: {
					event_name: eventName,
					event: { action, pull_request: { draft } },
				},
			});

			// Gate runs only for open PR human created comments containing /review when pr_number is empty.
			expect(evalActionsIf(jobs.gate.if, commentCtx("  /REVIEW"))).toBe(true);
			expect(evalActionsIf(jobs.gate.if, commentCtx("/reviewing"))).toBe(true);
			expect(evalActionsIf(jobs.gate.if, commentCtx("lgtm"))).toBe(false);
			expect(evalActionsIf(jobs.gate.if, commentCtx("/review", { action: "edited" }))).toBe(false);
			expect(evalActionsIf(jobs.gate.if, commentCtx("/review", { pr: null }))).toBe(false);
			expect(evalActionsIf(jobs.gate.if, commentCtx("/review", { state: "closed" }))).toBe(false);
			expect(evalActionsIf(jobs.gate.if, commentCtx("/review", { userType: "Bot" }))).toBe(false);
			expect(evalActionsIf(jobs.gate.if, commentCtx("/review", { prNumber: "42" }))).toBe(false);
			expect(evalActionsIf(jobs.gate.if, prCtx("opened"))).toBe(false);
			expect(evalActionsIf(jobs.gate.if, { inputs: { pr_number: "42" }, github: { event_name: "workflow_dispatch" } })).toBe(false);

			// Review skips gate cleanly on valid PR/dispatch triggers, blocks synchronize/draft/auto_review=false,
			// and requires gate success + run=true for issue_comment.
			expect(evalActionsIf(jobs.review.if, { ...prCtx("opened"), needs: { gate: { result: "skipped" } } })).toBe(true);
			expect(evalActionsIf(jobs.review.if, { ...prCtx("reopened"), needs: { gate: { result: "skipped" } } })).toBe(true);
			expect(evalActionsIf(jobs.review.if, { ...prCtx("ready_for_review"), needs: { gate: { result: "skipped" } } })).toBe(true);
			expect(
				evalActionsIf(jobs.review.if, {
					...prCtx("opened", false, true, "pull_request"),
					needs: { gate: { result: "skipped" } },
				}),
			).toBe(true);
			expect(evalActionsIf(jobs.review.if, { ...prCtx("synchronize"), needs: { gate: { result: "skipped" } } })).toBe(false);
			expect(evalActionsIf(jobs.review.if, { ...prCtx("opened", true), needs: { gate: { result: "skipped" } } })).toBe(false);
			expect(evalActionsIf(jobs.review.if, { ...prCtx("opened", false, false), needs: { gate: { result: "skipped" } } })).toBe(false);
			expect(evalActionsIf(jobs.review.if, { ...commentCtx("lgtm"), needs: { gate: { result: "skipped" } } })).toBe(false);
			expect(
				evalActionsIf(jobs.review.if, {
					inputs: { pr_number: "42" },
					github: { event_name: "workflow_dispatch" },
					needs: { gate: { result: "skipped" } },
				}),
			).toBe(true);
			expect(
				evalActionsIf(jobs.review.if, {
					...commentCtx("/review"),
					needs: { gate: { result: "success", outputs: { run: "true" } } },
				}),
			).toBe(true);
			expect(
				evalActionsIf(jobs.review.if, {
					...commentCtx("/reviewing"),
					needs: { gate: { result: "success", outputs: { run: "false" } } },
				}),
			).toBe(false);
			expect(
				evalActionsIf(jobs.review.if, {
					...commentCtx("/review"),
					needs: { gate: { result: "failure", outputs: { run: "true" } } },
				}),
			).toBe(false);
			expect(
				evalActionsIf(jobs.review.if, {
					...commentCtx("/review"),
					needs: { gate: { result: "cancelled", outputs: { run: "true" } } },
				}),
			).toBe(false);
		} else {
			expect(evalActionsIf(jobs.gate.if, commentCtx("\n  /REVIEW"))).toBe(true);
			expect(evalActionsIf(jobs.gate.if, commentCtx("lgtm"))).toBe(false);
			expect(evalActionsIf(jobs.gate.if, commentCtx("/review", { pr: null }))).toBe(false);
			expect(evalActionsIf(jobs.gate.if, commentCtx("/review", { state: "closed" }))).toBe(false);
			expect(evalActionsIf(jobs.gate.if, commentCtx("/review", { userType: "Bot" }))).toBe(false);
			expect(evalActionsIf(jobs.review.if, { needs: { gate: { result: "success", outputs: { run: "true" } } } })).toBe(true);
			expect(evalActionsIf(jobs.review.if, { needs: { gate: { result: "success", outputs: { run: "false" } } } })).toBe(false);
			expect(evalActionsIf(jobs.review.if, { needs: { gate: { result: "skipped", outputs: { run: "true" } } } })).toBe(false);
		}
	});
});

test("action uses bounded shallow checkout without tags and passes base_sha", () => {
	const checkout = action.runs.steps.find((s) => s.id === "checkout")!;
	expect(checkout.with?.["fetch-depth"]).toBe(100);
	expect(checkout.with?.["fetch-tags"]).toBe(false);
	expect(action.runs.steps.some((s) => s.id === "bun-cache" || s.id === "bun-cache-key")).toBe(false);
	expect(reviewStep.env?.BASE_SHA).toBe("${{ steps.gate.outputs.base_sha }}");
});

test("finalize receives the timeout signals", () => {
	const finalize = action.runs.steps.find((s) => s.name === "Finalize review")!;
	expect(finalize.env).toMatchObject({
		CHECKOUT_OUTCOME: "${{ steps.checkout.outcome }}",
		REVIEW_OUTCOME: "${{ steps.review.outcome }}",
		REVIEW_TIMED_OUT: "${{ steps.review.outputs.timed_out }}",
		DEADLINE: "${{ steps.gate.outputs.deadline }}",
	});
	expect(action.runs.steps.some((s) => s.id === "checkout")).toBe(true);
});

// The script needs GNU coreutils, which the Linux runners have.
describe.skipIf(process.platform !== "linux")("review step script", () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "or-review-step-"));
	});
	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	const VALID_HEAD_SHA = "c".repeat(40);
	const VALID_BASE_SHA = "b".repeat(40);

	/** Runs the step with `reviewer` (a shell script) in place of the CLI. */
	async function execStep(
		reviewer: string,
		secondsLeft: number,
		opts: {
			nowMs?: number | number[];
			deadlineSec?: number;
			softDeadlineSec?: number;
			baseSha?: string;
			actionPath?: string;
			extraEnv?: Record<string, string>;
		} = {},
	) {
		const runDir = mkdtempSync(join(dir, "run-"));
		const bin = join(runDir, "bin");
		mkdirSync(bin);
		writeFileSync(join(bin, "bun"), `#!/bin/bash\n${reviewer}\n`);
		chmodSync(join(bin, "bun"), 0o755);

		// Record the exact duration passed to GNU timeout while still running the real binary.
		const timeoutArgFile = join(runDir, "timeout-arg");
		writeFileSync(
			join(bin, "timeout"),
			`#!/bin/bash\nfor arg in "$@"; do\n  case "$arg" in\n    -*) ;;\n    *) echo "$arg" > '${timeoutArgFile}'; break ;;\n  esac\ndone\nexec /usr/bin/timeout "$@"\n`,
		);
		chmodSync(join(bin, "timeout"), 0o755);

		if (opts.nowMs !== undefined) {
			const stamps = Array.isArray(opts.nowMs) ? opts.nowMs : [opts.nowMs];
			const counterFile = join(runDir, "date-idx");
			writeFileSync(counterFile, "0");
			const cases = stamps
				.map((ms, idx) => `  ${idx}) ms=${ms}; sec=${Math.floor(ms / 1000)} ;;`)
				.join("\n");
			const last = stamps.at(-1)!;
			writeFileSync(
				join(bin, "date"),
				`#!/bin/bash\nidx=$(cat '${counterFile}')\necho $((idx + 1)) > '${counterFile}'\ncase "$idx" in\n${cases}\n  *) ms=${last}; sec=${Math.floor(last / 1000)} ;;\nesac\ncase "$1" in\n  +%s) echo "$sec" ;;\n  +%s%3N) echo "$ms" ;;\n  *) exec /bin/date "$@" ;;\nesac\n`,
			);
			chmodSync(join(bin, "date"), 0o755);
		}
		const output = join(runDir, "output");
		writeFileSync(output, "");
		const proc = Bun.spawn(["bash", "--noprofile", "--norc", "-eo", "pipefail", "-c", reviewStep.run!], {
			env: {
				...Object.fromEntries(Object.keys(reviewStep.env!).map((name) => [name, ""])),
				PATH: `${bin}:${process.env.PATH}`,
				GITHUB_WORKSPACE: runDir,
				GITHUB_OUTPUT: output,
				ACTION_PATH: opts.actionPath ?? "",
				PR_NUMBER: "1",
				HEAD_SHA: VALID_HEAD_SHA,
				BASE_SHA: opts.baseSha ?? "",
				SOFT_DEADLINE: String(opts.softDeadlineSec ?? 1111),
				DEADLINE: String(opts.deadlineSec ?? Math.floor(Date.now() / 1000) + secondsLeft),
				...opts.extraEnv,
			},
			stdout: "ignore",
			stderr: "pipe",
		});
		const stderr = await new Response(proc.stderr).text();
		const code = await proc.exited;
		const outputs = readFileSync(output, "utf8");
		// The caller uploads the transcript from here, also after a hard stop.
		expect(outputs).toMatch(/^review_dir=.+$/m);
		const timeoutDuration = (await Bun.file(timeoutArgFile).exists())
			? readFileSync(timeoutArgFile, "utf8").trim()
			: undefined;
		return { code, timedOut: outputs.includes("timed_out=true"), stderr, timeoutDuration };
	}

	async function runStep(reviewer: string, secondsLeft: number) {
		const { code, timedOut } = await execStep(reviewer, secondsLeft);
		return { code, timedOut };
	}

	test("stops a review at the deadline and reports the timeout", async () => {
		expect(await runStep("exec sleep 60", 2)).toEqual({ code: 1, timedOut: true });
	});

	test("reports a timeout when the checkout used all the time", async () => {
		expect(await runStep("exit 0", -1)).toEqual({ code: 1, timedOut: true });
	});

	test("passes on the exit code of a review that ends in time", async () => {
		expect(await runStep("exit 0", 60)).toEqual({ code: 0, timedOut: false });
	});

	test("reports a timeout when the reviewer submitted nothing before the limit", async () => {
		expect(await runStep("exit 124", 60)).toEqual({ code: 1, timedOut: true });
	});

	test("passes both limits and base-sha to the CLI", async () => {
		const args = join(dir, "args");
		await execStep(`echo "$*" > '${args}'`, 60, { baseSha: VALID_BASE_SHA });
		const passed = readFileSync(args, "utf8");
		expect(passed).toMatch(/ --soft-deadline 1111 --deadline \d+ /);
		expect(passed).toContain(` --base-sha ${VALID_BASE_SHA}`);
	});

	test("action and reusable workflow declare optional Vertex wiring", () => {
		expect(action.inputs.google_cloud_api_key?.default).toBe("");
		expect(action.inputs.google_cloud_project?.default).toBe("");
		expect(action.inputs.google_cloud_location?.default).toBe("");
		expect(reviewStep.env?.INPUT_GOOGLE_CLOUD_API_KEY).toBe("${{ inputs.google_cloud_api_key }}");
		expect(reviewStep.env?.INPUT_GOOGLE_CLOUD_PROJECT).toBe("${{ inputs.google_cloud_project }}");
		expect(reviewStep.env?.INPUT_GOOGLE_CLOUD_LOCATION).toBe("${{ inputs.google_cloud_location }}");

		const reusable = readYaml<{
			on: { workflow_call: { secrets: Record<string, { required: boolean }> } };
			jobs: { review: { steps: Step[] } };
		}>(".github/workflows/pr-review.yml");
		expect(reusable.on.workflow_call.secrets.GOOGLE_CLOUD_API_KEY?.required).toBe(false);
		const step = reusable.jobs.review.steps.find((s) => s.id === "review")!;
		expect(step.with?.google_cloud_api_key).toBe("${{ secrets.GOOGLE_CLOUD_API_KEY }}");
	});

	test("exports Vertex inputs when set and preserves inherited runner env when empty", async () => {
		const out = join(dir, "vertex-env");
		await execStep(
			`printf "%s|%s|%s" "\${GOOGLE_CLOUD_API_KEY:-}" "\${GOOGLE_CLOUD_PROJECT:-}" "\${GOOGLE_CLOUD_LOCATION:-}" > '${out}'`,
			60,
			{
				extraEnv: {
					INPUT_GOOGLE_CLOUD_API_KEY: "v-key",
					INPUT_GOOGLE_CLOUD_PROJECT: "v-proj",
					INPUT_GOOGLE_CLOUD_LOCATION: "global",
				},
			},
		);
		expect(readFileSync(out, "utf8")).toBe("v-key|v-proj|global");

		await execStep(
			`printf "%s|%s|%s" "\${GOOGLE_CLOUD_API_KEY:-}" "\${GOOGLE_CLOUD_PROJECT:-}" "\${GOOGLE_CLOUD_LOCATION:-}" > '${out}'`,
			60,
			{
				extraEnv: {
					GOOGLE_CLOUD_API_KEY: "inherited-key",
					GOOGLE_CLOUD_PROJECT: "inherited-proj",
					GOOGLE_CLOUD_LOCATION: "us-central1",
				},
			},
		);
		expect(readFileSync(out, "utf8")).toBe("inherited-key|inherited-proj|us-central1");
	});

	test("action and reusable workflow declare and forward optional labels input", async () => {
		expect(action.inputs.labels?.default).toBe("");
		expect(reviewStep.env?.INPUT_LABELS).toBe("${{ inputs.labels }}");

		const reusable = readYaml<{
			on: { workflow_call: { inputs: Record<string, { default: unknown }> } };
			jobs: { review: { steps: Step[] } };
		}>(".github/workflows/pr-review.yml");
		expect(reusable.on.workflow_call.inputs.labels?.default).toBe("");
		const step = reusable.jobs.review.steps.find((s) => s.id === "review")!;
		expect(step.with?.labels).toBe("${{ inputs.labels }}");

		// Empty labels omits --labels; multiline labels stays intact as one --labels= CLI argument.
		const out = join(dir, "labels-arg");
		const captureScript = `
for arg in "$@"; do
  case "$arg" in
    --labels=*)
      printf "%s" "\${arg#--labels=}" > '${out}'
      ;;
  esac
done
`;
		await execStep(captureScript, 60);
		expect(await Bun.file(out).exists()).toBe(false);

		const multiline = "-bug: Fixes a crash\nMemory: Memory reduction";
		await execStep(captureScript, 60, { extraEnv: { INPUT_LABELS: multiline } });
		expect(readFileSync(out, "utf8")).toBe(multiline);
	});

	test("does not report a failed or killed review as a timeout", async () => {
		expect(await runStep("kill -KILL $$", 60)).toEqual({ code: 137, timedOut: false });
		expect(await runStep("exit 1", 60)).toEqual({ code: 1, timedOut: false });
	});

	describe("deadline boundary", () => {
		const deadlineSec = 1_700_000_000;
		const softDeadlineSec = deadlineSec - 100;
		const deadlineMs = deadlineSec * 1000;
		const repoRoot = join(import.meta.dir, "..");

		test("above the limit: passes exact duration and preserves failures", async () => {
			const ok = await execStep("exit 0", 0, { nowMs: deadlineMs - 60_000, deadlineSec, softDeadlineSec });
			expect({ code: ok.code, timedOut: ok.timedOut, timeoutDuration: ok.timeoutDuration }).toEqual({
				code: 0,
				timedOut: false,
				timeoutDuration: "60.000s",
			});
			const fail = await execStep("exit 1", 0, { nowMs: deadlineMs - 60_000, deadlineSec, softDeadlineSec });
			expect({ code: fail.code, timedOut: fail.timedOut, timeoutDuration: fail.timeoutDuration }).toEqual({
				code: 1,
				timedOut: false,
				timeoutDuration: "60.000s",
			});
		});

		test("exactly 1s before the deadline: passes 1.000s and preserves failures before it", async () => {
			const ok = await execStep("exit 0", 0, { nowMs: deadlineMs - 1_000, deadlineSec, softDeadlineSec });
			expect({ code: ok.code, timedOut: ok.timedOut, timeoutDuration: ok.timeoutDuration }).toEqual({
				code: 0,
				timedOut: false,
				timeoutDuration: "1.000s",
			});
			const fail = await execStep("exit 1", 0, { nowMs: deadlineMs - 1_000, deadlineSec, softDeadlineSec });
			expect({ code: fail.code, timedOut: fail.timedOut, timeoutDuration: fail.timeoutDuration }).toEqual({
				code: 1,
				timedOut: false,
				timeoutDuration: "1.000s",
			});
		});

		test.each([
			[100, "0.100s"],
			[1, "0.001s"],
		])("inside the last second (%dms left): enforces exact %s timeout", async (leftMs, expectedDuration) => {
			const res = await execStep("exec sleep 5", 0, { nowMs: deadlineMs - leftMs, deadlineSec, softDeadlineSec });
			expect({ code: res.code, timedOut: res.timedOut, timeoutDuration: res.timeoutDuration }).toEqual({
				code: 1,
				timedOut: true,
				timeoutDuration: expectedDuration,
			});
		});

		test("real CLI crossing DEADLINE during startup exits 124 and reports timeout", async () => {
			// Give timeout ample headroom (5.000s) while real wall time is past deadlineSec so Bun reaches parseDeadline first.
			const cliExit = await execStep(`exec "${process.execPath}" "$@"`, 0, {
				nowMs: deadlineMs - 5_000,
				deadlineSec,
				softDeadlineSec,
				actionPath: repoRoot,
			});
			expect({ code: cliExit.code, timedOut: cliExit.timedOut, timeoutDuration: cliExit.timeoutDuration }).toEqual({
				code: 1,
				timedOut: true,
				timeoutDuration: "5.000s",
			});
			expect(cliExit.stderr).toContain("already passed");

			// Inside the last second (100ms left), either timeout 0.100s or parseDeadline may fire first; both report timeout.
			const subSecond = await execStep(`exec "${process.execPath}" "$@"`, 0, {
				nowMs: deadlineMs - 100,
				deadlineSec,
				softDeadlineSec,
				actionPath: repoRoot,
			});
			expect({ code: subSecond.code, timedOut: subSecond.timedOut, timeoutDuration: subSecond.timeoutDuration }).toEqual({
				code: 1,
				timedOut: true,
				timeoutDuration: "0.100s",
			});
		});

		test("inside the last second: fast non-timeout failure stays a failure, post-deadline kill is timeout", async () => {
			const fail = await execStep("exit 1", 0, { nowMs: deadlineMs - 500, deadlineSec, softDeadlineSec });
			expect({ code: fail.code, timedOut: fail.timedOut, timeoutDuration: fail.timeoutDuration }).toEqual({
				code: 1,
				timedOut: false,
				timeoutDuration: "0.500s",
			});
			const oom = await execStep("kill -KILL $$", 0, { nowMs: deadlineMs - 500, deadlineSec, softDeadlineSec });
			expect({ code: oom.code, timedOut: oom.timedOut }).toEqual({ code: 137, timedOut: false });
			// A SIGKILL observed at or after deadline_ms is treated as timeout's kill-after.
			const killedAtDeadline = await execStep("kill -KILL $$", 0, {
				nowMs: [deadlineMs - 500, deadlineMs],
				deadlineSec,
				softDeadlineSec,
			});
			expect({ code: killedAtDeadline.code, timedOut: killedAtDeadline.timedOut }).toEqual({ code: 1, timedOut: true });
		});

		test.each([
			["at zero", deadlineMs],
			["1ms past the deadline", deadlineMs + 1],
			["well past the deadline", deadlineMs + 5_000],
		])("%s: reports timeout without starting bun", async (_label, nowMs) => {
			const marker = join(dir, "ran");
			const res = await execStep(`touch '${marker}'; exit 0`, 0, { nowMs, deadlineSec, softDeadlineSec });
			expect({ code: res.code, timedOut: res.timedOut, timeoutDuration: res.timeoutDuration }).toEqual({
				code: 1,
				timedOut: true,
				timeoutDuration: undefined,
			});
			expect(await Bun.file(marker).exists()).toBe(false);
		});
	});
});

test("reusable workflow model default matches action.yml", () => {
	const wf = readYaml<{ on: { workflow_call: { inputs: Record<string, { default: string }> } } }>(".github/workflows/pr-review.yml");
	expect(wf.on.workflow_call.inputs.model!.default).toBe(action.inputs.model!.default);
	expect(action.inputs.model!.default).toBe(DEFAULT_REVIEW_MODELS.join(","));
});
