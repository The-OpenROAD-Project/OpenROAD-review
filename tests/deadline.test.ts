/** The time limits of a review: the soft stop, the last call, and what a stopped run leaves behind. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, type FauxProviderHandle, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { type AgentSessionEvent, defineTool, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { formatCheckRunSummary, formatCheckRunTitle } from "../src/action/finalize.ts";
import { renderMarkdown, renderSummary } from "../src/cli/render.ts";
import { stepSummary } from "../src/cli/trace.ts";
import { emptyUsage, modelRuntime, runPiStage, type StageEvent, setModelRuntime } from "../src/core/agent.ts";
import { DeadlineExpiredError, LAST_CALL_MESSAGE, lastCallTime, parseDeadline, SOFT_STOP_MESSAGE } from "../src/core/deadline.ts";
import { assessmentProblem, review, runStageWithTimeout, type StageTimeoutResult } from "../src/core/review.ts";
import { type RunResult, SoloOutput, STOPPED_EARLY_NO_FINDINGS, STOPPED_EARLY_NOTICE } from "../src/core/schema.ts";
import { type TurnEvent, TurnLog } from "../src/core/turn-log.ts";
import { buildReviewPayload } from "../src/source/github-post.ts";
import { resolveTarget } from "../src/source/target.ts";
import { makeRepo } from "./helpers.ts";

const HOUR = 60 * 60_000;
const SOFT_STOP = SOFT_STOP_MESSAGE.slice(0, 40);
const LAST_CALL = LAST_CALL_MESSAGE.slice(0, 40);

let faux: FauxProviderHandle;
let repo: Awaited<ReturnType<typeof makeRepo>>;

beforeAll(async () => {
	repo = await makeRepo();
	const piDir = mkdtempSync(join(tmpdir(), "openroad-review-pi-"));
	const rt = await ModelRuntime.create({ authPath: join(piDir, "auth.json"), modelsPath: null, refreshOnCreate: false });
	faux = fauxProvider({ provider: "faux", models: [{ id: "scripted", reasoning: true }, { id: "small", contextWindow: 40_000 }] });
	rt.registerNativeProvider(faux.provider);
	await rt.setRuntimeApiKey("faux", "test");
	setModelRuntime(rt);
});

/** One model request: what the model saw, and signals to answer it by. */
interface Turn {
	seen: string;
	reasoning: unknown;
	aborted: Promise<void>;
	/** Resolves when the soft stop has been requested. */
	softStop: Promise<void>;
}
type Reply = (turn: Turn) => Promise<ReturnType<typeof fauxAssistantMessage>>;

const assessment = (verdict: "auto-merge" | "human-review") => ({
	verdict,
	risk: "low",
	rationale: "Changes area().",
	...(verdict === "human-review" ? { focus: [{ file: "openroad/rsz/src/Resizer.cc", why: "Not checked." }] } : {}),
});
const submit = (findings: Parameters<typeof fauxToolCall>[1][] = [], verdict: "auto-merge" | "human-review" = "human-review") =>
	fauxAssistantMessage(fauxToolCall("submit", { merge_assessment: assessment(verdict), findings }), { stopReason: "toolUse" });
const look = () => fauxAssistantMessage(fauxToolCall("look", {}), { stopReason: "toolUse" });
const prose: Reply = async () => fauxAssistantMessage("Done.");
/** A request that gets no answer until it is aborted. */
const hang: Reply = async (turn) => {
	await turn.aborted;
	return fauxAssistantMessage("never delivered");
};

function script(replies: Reply[]) {
	const turns: Turn[] = [];
	const softStop = Promise.withResolvers<void>();
	faux.setResponses(
		replies.map((reply) => (context: unknown, options?: { signal?: AbortSignal; reasoning?: unknown }) => {
			const signal = options?.signal;
			const turn: Turn = {
				seen: JSON.stringify(context),
				reasoning: options?.reasoning,
				aborted: new Promise((resolve) => signal?.addEventListener("abort", () => resolve())),
				softStop: softStop.promise,
			};
			turns.push(turn);
			return reply(turn);
		}),
	);
	const onEvent = (e: StageEvent) => {
		if (e.type === "deadline") softStop.resolve();
	};
	return { turns, onEvent };
}

/** Runs one stage against scripted replies. The limits are in ms from now. */
async function runScript(replies: Reply[], limits?: { soft: number; hard: number }, { model = "scripted", code = "code" } = {}) {
	const { turns, onEvent } = script(replies);
	const events: StageEvent[] = [];
	const now = Date.now();
	const run = await runPiStage(
		{
			name: "review",
			system: "SYSTEM PROMPT",
			task: "Review the change.",
			tools: [
				defineTool({
					name: "look",
					label: "Look",
					description: "Look at the code.",
					parameters: Type.Object({}),
					execute: async () => ({ content: [{ type: "text", text: code }], details: {} }),
				}),
			],
			output: SoloOutput,
			outputDescription: "Submit.",
			check: assessmentProblem,
			model: { model: `faux/${model}`, thinking: "high" },
			deadline: limits && { soft: now + limits.soft, hard: now + limits.hard },
		},
		(e) => {
			events.push(e);
			onEvent(e);
		},
	);
	const deadlineEvents = events.filter((e) => e.type === "deadline").length;
	return { run, turns, events, deadlineEvents, transcript: JSON.stringify(run.transcript) };
}

const modelEvents = (events: StageEvent[]) => events.flatMap((e) => (e.type === "model" ? [e.event] : []));
/** The `turn.attempt` of each logged request. */
const requests = (events: StageEvent[]) => modelEvents(events).flatMap((e) => (e.type === "request" ? [`${e.turn}.${e.attempt}`] : []));

describe("soft stop", () => {
	/** Reaches the soft stop during the first turn and leaves the last call far away. */
	const SOFT = { soft: 200, hard: HOUR };
	const lookUntilSoftStop: Reply = async (turn) => {
		await turn.softStop;
		return look();
	};

	test("asks the running model to submit, and marks the review as stopped early", async () => {
		const { run, turns, events } = await runScript([lookUntilSoftStop, async () => submit()], SOFT);
		expect(turns).toHaveLength(2);
		// The accepted submit ends the run, without a third turn that was never sent.
		expect(requests(events)).toEqual(["1.1", "2.1"]);
		expect(turns[0]!.seen).not.toContain(SOFT_STOP);
		expect(turns[1]!.seen).toContain(SOFT_STOP);
		expect(run.output?.findings).toEqual([]);
		expect(run.usage.error).toBeUndefined();
		expect(run.stoppedEarly).toBe(true);
	});

	test("does not accept auto-merge for a review that stopped early", async () => {
		const { run, turns } = await runScript([lookUntilSoftStop, async () => submit([], "auto-merge"), async () => submit()], SOFT);
		expect(turns[2]!.seen).toContain("you stopped before the review was complete");
		expect(run.output?.merge_assessment.verdict).toBe("human-review");
	});

	test("counts a review as finished when it submits before it sees the message", async () => {
		const submitAfterSoftStop: Reply = async (turn) => {
			await turn.softStop;
			return submit([], "auto-merge");
		};
		const { run, turns, transcript } = await runScript([submitAfterSoftStop, hang], SOFT);
		expect(run.output?.merge_assessment.verdict).toBe("auto-merge");
		expect(run.stoppedEarly).toBe(false);
		expect(turns).toHaveLength(1);
		expect(transcript).not.toContain(SOFT_STOP);
	});

	test("asks for submit alone at once when the model answers in prose", async () => {
		const { run, turns } = await runScript([lookUntilSoftStop, prose, async () => submit()], SOFT);
		expect(turns).toHaveLength(3);
		expect(turns[2]!.seen).toContain(LAST_CALL);
		expect({ early: run.stoppedEarly, timedOut: run.timedOut, output: run.output?.findings }).toEqual({ early: true, timedOut: false, output: [] });
	});

	test("does not call a provider failure a timeout", async () => {
		const denied: Reply = async () => fauxAssistantMessage([], { stopReason: "error", errorMessage: "400 invalid request" });
		const { run } = await runScript([lookUntilSoftStop, denied, denied, denied], SOFT);
		expect({ early: run.stoppedEarly, timedOut: run.timedOut }).toEqual({ early: false, timedOut: false });
		expect(run.usage.error).toBe("stage ended without a valid submit; last model error: 400 invalid request");
	});

	test("stops immediately after an accepted submit without running a closing turn", async () => {
		const { run, turns, deadlineEvents } = await runScript([async () => submit(), hang], SOFT);
		expect(turns).toHaveLength(1);
		expect(run.output?.findings).toEqual([]);
		expect({ early: run.stoppedEarly, error: run.usage.error, deadlineEvents }).toEqual({ early: false, error: undefined, deadlineEvents: 0 });
	});

	test("does not change a review that ends before it", async () => {
		const replies = [async () => look(), prose, async () => submit(), prose];
		const limited = await runScript(replies, { soft: HOUR / 2, hard: HOUR });
		const unlimited = await runScript(replies);
		for (const { run, turns, deadlineEvents } of [limited, unlimited]) {
			expect({ early: run.stoppedEarly, turns: turns.length, deadlineEvents }).toEqual({ early: false, turns: 3, deadlineEvents: 0 });
		}
		// The model sees the same request, except for ids, times and the temporary directory.
		const seen = (run: typeof limited) =>
			run.turns.map((t) => t.seen.replace(/"timestamp":\d+|"durationMs":\d+|tool:\d+:\w+|openroad-review-session-\w+/g, ""));
		expect(seen(limited)).toEqual(seen(unlimited));
	});
});

describe("a model that does not answer the soft stop", () => {
	/** The last call comes at 300 ms. */
	const SHORT = { soft: 100, hard: 400 };

	test("loses its turn and gets one last request for submit", async () => {
		const { run, turns, transcript } = await runScript([hang, async () => submit()], SHORT);
		expect(turns).toHaveLength(2);
		const last = turns[1]!;
		expect(last.seen).toContain("SYSTEM PROMPT");
		expect(last.seen).toContain(LAST_CALL);
		expect(last.seen).not.toContain("never delivered");
		// The soft stop never reached the model, so it does not join the last request.
		expect(transcript).not.toContain(SOFT_STOP);
		expect([turns[0]!.reasoning, last.reasoning]).toEqual(["high", "low"]);
		expect(run.output?.findings).toEqual([]);
		expect(run.stoppedEarly).toBe(true);
	});

	test("gets another request when the first last call hangs", async () => {
		const lookUntilSoftStop: Reply = async (turn) => {
			await turn.softStop;
			return look();
		};
		for (const early of [[hang], [prose, hang]]) {
			const { run, turns } = await runScript([lookUntilSoftStop, prose, ...early, async () => submit()], { soft: 100, hard: 1000 });
			expect(turns).toHaveLength(3 + early.length);
			expect(turns.at(-1)!.seen).toContain(LAST_CALL);
			expect(run.output?.findings).toEqual([]);
		}
	});

	test("can still submit when it loses a context compaction", async () => {
		const summary: Reply = async () => fauxAssistantMessage("Summary of the review so far.");
		const lookTwice = [async () => look(), async () => look()];
		const { run, events } = await runScript([...lookTwice, hang, summary, async () => submit()], { soft: 1000, hard: 2500 }, {
			model: "small",
			code: "int x; ".repeat(7000),
		});
		expect(run.output?.findings).toEqual([]);
		expect(run.stoppedEarly).toBe(true);
		const log = modelEvents(events);
		expect(log.filter((e) => e.type === "compaction").map((e) => e.error)).toEqual(["aborted", undefined]);
		// No third turn before the last call: pi announced it, but never sent it.
		expect(log.filter((e) => e.type === "turn").map((e) => [e.turn, e.error])).toEqual([
			[1, undefined],
			[2, undefined],
			[3, undefined],
		]);
	});

	test("still gets the last call after every reminder was used", async () => {
		const { run, turns } = await runScript([prose, prose, hang, async () => submit()], { soft: 300, hard: 900 });
		expect(turns[3]!.seen).toContain(LAST_CALL);
		expect(run.output?.findings).toEqual([]);
	});

	test("does not wait for the retry delay after a provider error", async () => {
		const overloaded: Reply = async () => fauxAssistantMessage([], { stopReason: "error", errorMessage: "503 overloaded" });
		const started = performance.now();
		const { run, turns, transcript } = await runScript([overloaded, async () => submit()], SHORT);
		expect(performance.now() - started).toBeLessThan(1_500); // The first retry delay is 2 s.
		expect(turns).toHaveLength(2);
		expect(turns[1]!.seen).toContain(LAST_CALL);
		expect(run.output?.findings).toEqual([]);
		expect(run.stoppedEarly).toBe(true);
		expect(transcript).toContain("503 overloaded");
	});

	test("cannot use another tool after that", async () => {
		const { run, transcript } = await runScript([hang, async () => look(), async () => submit()], SHORT);
		expect(transcript).toContain("Tool look not found");
		expect(run.output?.findings).toEqual([]);
	});

	test("fails as a timeout when it still submits nothing", async () => {
		const { run } = await runScript([hang, prose, prose], SHORT);
		expect(run.output).toBeUndefined();
		expect({ early: run.stoppedEarly, timedOut: run.timedOut }).toEqual({ early: false, timedOut: true });
		expect(run.usage.error).toBe("stage ended without a valid submit before the time limit");
	});
});

describe("turn log", () => {
	test("records the wait, tokens, error and retry of every request", async () => {
		const slow: Reply = async () => {
			await Bun.sleep(300);
			return look();
		};
		const overloaded: Reply = async () => fauxAssistantMessage([], { stopReason: "error", errorMessage: "503 overloaded" });
		const { events, transcript } = await runScript([slow, overloaded, async () => submit(), prose]);
		const log = modelEvents(events);
		expect(log.map((e) => `${e.type} ${"turn" in e ? e.turn : ""}${"attempt" in e ? `.${e.attempt}` : ""}`)).toEqual([
			"request 1.1",
			"response 1.1",
			"turn 1.1",
			"request 2.1",
			"turn 2.1",
			"retry 2",
			"request 2.2",
			"response 2.2",
			"turn 2.2",
		]);
		const [first, failed] = log.filter((e) => e.type === "turn");
		expect(first!.wait_seconds).toBeGreaterThanOrEqual(0.3);
		expect(first!.seconds).toBeGreaterThanOrEqual(first!.wait_seconds);
		expect(first!.tokens.input + first!.tokens.cache_read).toBeGreaterThan(0);
		expect(first!.tokens.output).toBeGreaterThan(0);
		expect(first!.error).toBeUndefined();
		expect(failed!.error).toBe("503 overloaded");
		expect(log.find((e) => e.type === "retry")).toMatchObject({ retry: 1, max_retries: 8, delay_seconds: 2, error: "503 overloaded" });
		// pi drops the failed request from its own message list.
		expect(transcript).toContain("503 overloaded");
	}, 20_000);

	test("names a failure that has no message, and counts streamed tokens", () => {
		const log: TurnEvent[] = [];
		const turns = new TurnLog((e) => log.push(e));
		const message = (output: number, stopReason = "stop") => ({
			role: "assistant",
			stopReason,
			errorMessage: "",
			usage: { input: 10, cacheWrite: 5, cacheRead: 100, output },
		});
		const send = (event: object) => turns.handle(event as AgentSessionEvent);
		send({ type: "turn_start" });
		send({ type: "message_update", message: message(1) });
		send({ type: "message_update", message: message(7) });
		expect(log.at(-1)).toMatchObject({ type: "response", tokens: { input: 15, cache_read: 100, output: 7 } });
		send({ type: "message_end", message: message(7, "aborted") });
		expect(log.at(-1)).toMatchObject({ type: "turn", error: "aborted" });
	});

	test("leaves out a turn that an abort cancelled before it was sent", () => {
		const log: TurnEvent[] = [];
		const turns = new TurnLog((e) => log.push(e));
		const send = (event: object) => turns.handle(event as AgentSessionEvent);
		const aborted = { role: "assistant", stopReason: "aborted", usage: { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 } };
		// pi compacts before a prompt, and after the abort it still starts and ends the run.
		send({ type: "compaction_start" });
		send({ type: "compaction_end", aborted: true });
		send({ type: "agent_start" });
		send({ type: "turn_start" });
		send({ type: "message_end", message: aborted });
		send({ type: "agent_settled" });
		send({ type: "agent_start" });
		send({ type: "turn_start" });
		expect(log.map((e) => e.type)).toEqual(["compaction_start", "compaction", "request"]);
		expect(log.at(-1)).toMatchObject({ turn: 1 });
	});

	test("records a context compaction and its retry", () => {
		const log: TurnEvent[] = [];
		const turns = new TurnLog((e) => log.push(e));
		const send = (event: object) => turns.handle(event as AgentSessionEvent);
		send({ type: "compaction_start" });
		send({ type: "summarization_retry_scheduled", attempt: 1, maxAttempts: 8, delayMs: 5000, errorMessage: "503 overloaded" });
		send({ type: "summarization_retry_attempt_start" });
		send({ type: "compaction_end", aborted: false, result: { usage: { input: 10, cacheWrite: 0, cacheRead: 20, output: 30 } } });
		expect(log).toMatchObject([
			{ type: "compaction_start" },
			{ type: "retry", retry: 1, delay_seconds: 5, error: "503 overloaded" },
			{ type: "compaction_start" },
			{ type: "compaction", tokens: { input: 10, cache_read: 20, output: 30 }, error: undefined },
		]);
		// pi reports a second overflow without starting another compaction.
		send({ type: "compaction_end", aborted: false, errorMessage: "recovery failed" });
		expect(log.at(-1)).toMatchObject({ type: "compaction", seconds: undefined, error: "recovery failed" });
	});
});

describe("limits", () => {
	const now = 1_800_000_000_000;

	test("the last call comes at 40 of 45 minutes", () => {
		expect(lastCallTime({ soft: 30, hard: 45 })).toBe(40);
	});

	test("are read as a pair of epoch seconds", () => {
		expect(parseDeadline(undefined, undefined, now)).toBeUndefined();
		expect(parseDeadline("1800000040", "1800000060", now)).toEqual({ soft: now + 40_000, hard: now + 60_000 });
	});

	test("boundary around hard deadline matches millisecond comparison", () => {
		const hard = "1800000000";
		const soft = "1799999990";
		const expected = { soft: 1_799_999_990_000, hard: 1_800_000_000_000 };
		// Clearly above, exactly 1s before, and inside the last second all parse.
		expect(parseDeadline(soft, hard, now - 60_000)).toEqual(expected);
		expect(parseDeadline(soft, hard, now - 1_000)).toEqual(expected);
		expect(parseDeadline(soft, hard, now - 500)).toEqual(expected);
		expect(parseDeadline(soft, hard, now - 1)).toEqual(expected);
		// Zero remaining and past the deadline are rejected as already passed.
		expect(() => parseDeadline(soft, hard, now)).toThrow(DeadlineExpiredError);
		expect(() => parseDeadline(soft, hard, now + 1)).toThrow(DeadlineExpiredError);
		expect(() => parseDeadline(soft, hard, now + 5_000)).toThrow(DeadlineExpiredError);
	});

	test.each([
		["1800000040", undefined, "must be given together"],
		[undefined, "1800000060", "must be given together"],
		["soon", "1800000060", "--soft-deadline must be a time in epoch seconds"],
		["1800000040", "1e12", "--deadline must be a time in epoch seconds"],
		["1800000060", "1800000060", "must be before --deadline"],
		["1799999990", "1800000000", "already passed"],
		["1800000040", "1800000060000", "more than 24 hours away"],
	])("reject %p and %p", (soft, hard, message) => {
		expect(() => parseDeadline(soft, hard, now)).toThrow(message);
	});
});

describe("a review that stopped early", () => {
	const bug = {
		title: "int overflow in area()",
		severity: "high",
		kind: "bug",
		trigger: "w = h = 70000",
		consequence: "negative area",
		proof: "Product of two ints is computed in int.",
		locations: [{ file: "openroad/rsz/src/Resizer.cc", line: 5, code_snippet: "  int a = w * h;" }],
	};
	type Run = { result: RunResult; diff: string };
	let complete: Run;
	let empty: Run;
	let withBug: Run;

	beforeAll(async () => {
		const target = await resolveTarget({ kind: "commit", rev: repo.head }, { repoPath: repo.dir, repo: "example/repo" });
		const run = (replies: Reply[], soft: number, hard: number) => {
			const { onEvent } = script(replies);
			const now = Date.now();
			return review({
				target,
				repoPath: repo.dir,
				models: { default: { model: "faux/scripted", thinking: "off" } },
				deadline: { soft: now + soft, hard: now + hard },
				onEvent,
			});
		};
		complete = await run([async () => submit(), prose], HOUR / 2, HOUR);
		empty = await run([hang, async () => submit()], 1000, 2500);
		withBug = await run([hang, async () => submit([bug])], 1000, 2500);
	}, 60_000);

	/** Every text a person reads about a run. */
	const texts = ({ result, diff }: Run) => ({
		review: renderMarkdown(result),
		terminal: renderSummary(result, "review.md"),
		step: stepSummary(result),
		posted: buildReviewPayload(result, diff).body,
		checkRun: formatCheckRunSummary("success", result),
	});

	test("says so everywhere, with and without findings", () => {
		for (const run of [empty, withBug]) {
			expect(run.result.stopped_early).toBe(true);
			for (const text of Object.values(texts(run))) expect(text).toContain(STOPPED_EARLY_NOTICE);
		}
		expect(texts(withBug).posted).toContain("int overflow in area()");
		expect(formatCheckRunTitle("success", withBug.result)).toBe("Stopped early: 1 bug");
	});

	test("never shows the clean result when it found nothing", () => {
		const { posted, review: draft, step } = texts(empty);
		expect(posted).not.toContain("✅");
		expect(posted).toContain(STOPPED_EARLY_NO_FINDINGS);
		expect(draft).not.toContain("No correctness findings.");
		expect(step).toContain("| review | stopped early |");
		expect(formatCheckRunTitle("success", empty.result)).toBe("Stopped early: no correctness findings so far");
	});

	test("a review that finished in time says nothing about it", () => {
		expect(JSON.parse(JSON.stringify(complete.result))).not.toHaveProperty("stopped_early");
		for (const text of Object.values(texts(complete))) expect(text).not.toMatch(/stopped/i);
		expect(texts(complete).posted).toContain("✅ No correctness findings.");
		expect(formatCheckRunTitle("success", complete.result)).toBe("No correctness findings");
	});
});

describe("command line", () => {
	const main = join(import.meta.dir, "../src/cli/main.ts");
	const homes: string[] = [];
	afterAll(() => {
		for (const home of homes) rmSync(home, { recursive: true, force: true });
	});

	function spawn(...args: string[]) {
		const home = mkdtempSync(join(tmpdir(), "openroad-review-home-"));
		homes.push(home);
		const proc = Bun.spawn(["bun", "--preload", join(import.meta.dir, "fixtures/stalled-gemini.ts"), main, ...args], {
			env: { PATH: process.env.PATH, HOME: home, OPENROAD_REVIEW_HOME: home, GEMINI_API_KEY: "test", CI: "true" },
			stdout: "ignore",
			stderr: "pipe",
		});
		return { proc, home };
	}
	/** Starts a review whose second model request hangs. */
	const startReview = (...args: string[]) =>
		spawn("--range", `${repo.base}..${repo.head}`, "--repo-path", repo.dir, "--trace", ...args);
	const inSeconds = (n: number) => String(Math.ceil(Date.now() / 1000) + n);

	test("a hard stop logs the request in flight and leaves the transcript", async () => {
		const { proc, home } = startReview("--model", "google/gemini-4-neon");
		let log = "";
		const decoder = new TextDecoder();
		for await (const chunk of proc.stderr) {
			log += decoder.decode(chunk, { stream: true });
			// The tool ran, so the second request is on its way.
			if (log.includes("→ list_dir") && !proc.killed) {
				await Bun.sleep(500);
				proc.kill("SIGTERM");
			}
		}
		expect(await proc.exited).toBe(143);
		expect(log).toMatch(/\[review\] turn 1: waited [\d.]+s, took [\d.]+s, tokens 1200 in, 0 cached, 34 out\n/);
		expect(log).toMatch(/Stopped by SIGTERM in turn 2, after [\d.]+s without a response\./);

		const files = readdirSync(home, { recursive: true, encoding: "utf8" }).filter((f) => f.startsWith("runs/") && /\.\w+$/.test(f));
		expect(files).toHaveLength(1);
		expect(files[0]).toEndWith("transcripts/review.json");
		const roles = (JSON.parse(readFileSync(join(home, files[0]!), "utf8")) as { role: string }[]).map((m) => m.role);
		expect(roles.slice(-3)).toEqual(["user", "assistant", "toolResult"]);
	}, 30_000);

	test("exits like a timeout when the reviewer submits nothing before the limit", async () => {
		const { proc } = startReview("--model", "google/gemini-4-neon", "--soft-deadline", inSeconds(2), "--deadline", inSeconds(9));
		const log = await new Response(proc.stderr).text();
		expect(log).toContain("soft time limit reached");
		expect(log).toContain("aborting the current turn");
		expect(log).toContain("nothing posted");
		expect(await proc.exited).toBe(124);
	}, 30_000);

	test("exits 124 when the deadline has already passed before the review starts", async () => {
		const pastHard = String(Math.floor(Date.now() / 1000) - 1);
		const pastSoft = String(Math.floor(Date.now() / 1000) - 10);
		const { proc } = startReview("--soft-deadline", pastSoft, "--deadline", pastHard);
		const log = await new Response(proc.stderr).text();
		expect(log).toContain("already passed");
		expect(await proc.exited).toBe(124);
	});

	test("refuses a deadline that it would ignore", async () => {
		const limits = ["--soft-deadline", inSeconds(300), "--deadline", inSeconds(600)];
		const refusal = async (...args: string[]) => new Response(spawn(...args, ...limits).proc.stderr).text();
		expect(await refusal("1", "--engine", "agy")).toContain("only supported with --engine pi");
		expect(await refusal("bench")).toContain("not to bench");
		// Unsupported modes and invalid targets/flags still exit 1 even if the deadline is already in the past.
		const pastLimits = ["--soft-deadline", "1700000000", "--deadline", "1700000100"];
		for (const args of [
			["1", "--engine", "agy"],
			["bench"],
			["bogus"],
			["--range", "broken"],
			["--commit", "HEAD", "--post"],
			["1", "--expect-head", "cafe"],
		]) {
			expect(await spawn(...args, ...pastLimits).proc.exited).toBe(1);
		}
	}, 30_000);
});

describe("multi-model deadline", () => {
	test("hard cutoff aborts a hung secondary stage so primary results return and incomplete secondary forces human-review", async () => {
		const target = await resolveTarget({ kind: "commit", rev: repo.head }, { repoPath: repo.dir, repo: "org/repo" });
		const piDir = mkdtempSync(join(tmpdir(), "openroad-review-hardcut-"));
		const rt = await ModelRuntime.create({ authPath: join(piDir, "auth.json"), modelsPath: null, refreshOnCreate: false });
		const prev = await modelRuntime();
		const p = fauxProvider({
			provider: "faux",
			models: [{ id: "gemini-4-neon" }, { id: "gemini-4-hydrogen" }],
		});
		rt.registerNativeProvider(p.provider);
		await rt.setRuntimeApiKey("faux", "test");
		setModelRuntime(rt);
		try {
			let secondaryAborted = false;
			const respond = (_ctx: unknown, options: { signal?: AbortSignal } | undefined, _s: unknown, model: { id: string }) => {
				if (model.id === "gemini-4-neon") {
					return fauxAssistantMessage(
						fauxToolCall("submit", { merge_assessment: assessment("auto-merge"), findings: [] }),
						{ stopReason: "toolUse" },
					);
				}
				return new Promise<ReturnType<typeof fauxAssistantMessage>>((resolve) => {
					options?.signal?.addEventListener("abort", () => {
						secondaryAborted = true;
						resolve(fauxAssistantMessage("aborted"));
					});
				});
			};
			p.setResponses([respond, respond, respond, respond, respond]);
			const now = Date.now();
			const out = await review({
				target,
				repoPath: repo.dir,
				deadline: { soft: now + 300, hard: now + 1_500 },
				models: {
					default: { model: "faux/gemini-4-neon", thinking: "off" },
					reviews: [
						{ model: "faux/gemini-4-neon", thinking: "off" },
						{ model: "faux/gemini-4-hydrogen", thinking: "off" },
					],
				},
			});
			expect(out.timedOut).toBe(false);
			expect(secondaryAborted).toBe(true);
			expect(out.result.merge_assessment?.verdict).toBe("human-review");
			expect(out.result.merge_assessment?.focus?.length).toBeGreaterThan(0);
			expect(out.result.reviews?.[0]?.stopped_early).toBeUndefined();
			expect(out.result.reviews?.[1]?.timed_out).toBe(true);
			const summary = stepSummary(out.result);
			expect(summary).toContain("| review-neon | ok |");
			expect(summary).toContain("| review-hydrogen | failed |");
			const post = buildReviewPayload(out.result, out.diff);
			expect(post.body.split("<details>")[0]).not.toContain("> **Review stopped early.**");
			expect(post.body).toContain("Gemini 4 Hydrogen — Review did not complete");

			const partialRun: RunResult = {
				...out.result,
				stopped_early: true,
				reviews: [
					out.result.reviews![0]!,
					{
						stage: "review-hydrogen",
						model: "faux/gemini-4-hydrogen",
						stopped_early: true,
						merge_assessment: {
							verdict: "human-review",
							risk: "low",
							rationale: "Interrupted.",
							focus: [{ file: "openroad/rsz/src/Resizer.cc", why: "Verify." }],
						},
						findings: [],
						hygiene: [],
					},
				],
				usage: [out.result.usage[0]!, { ...out.result.usage[1]!, error: undefined }],
			};
			const softSubmitted = buildReviewPayload(partialRun, out.diff);
			expect(softSubmitted.body.split("<details>")[0]).not.toContain("> **Review stopped early.**");
			expect(softSubmitted.body).toContain("<summary>Gemini 4 Hydrogen —");
			expect(softSubmitted.body).toContain("stopped early</summary>");
			expect(stepSummary(partialRun)).toMatch(/\| review-neon \| ok \|[\s\S]*\| review-hydrogen \| stopped early \|/);
		} finally {
			setModelRuntime(prev);
			rmSync(piDir, { recursive: true, force: true });
		}
	}, 15_000);

	test("runStageWithTimeout snapshots captured transcript and drops late events/mutations on a hung stage", async () => {
		const events: StageEvent[] = [];
		const liveTranscript: unknown[] = [{ role: "user", content: "hi" }];
		const settledLate = Promise.withResolvers<void>();
		let releaseInvoke: (() => void) | undefined;

		const res = await runStageWithTimeout(
			{ name: "review-hydrogen", model: { model: "google/gemini-4-hydrogen" } },
			40,
			(onStageEvent) => {
				onStageEvent({ type: "message", stage: "review-hydrogen", transcript: liveTranscript });
				return new Promise<StageTimeoutResult<unknown>>((resolve) => {
					releaseInvoke = () => {
						liveTranscript.push({ role: "assistant", content: "late mutation" });
						onStageEvent({
							type: "end",
							stage: "review-hydrogen",
							usage: emptyUsage("review-hydrogen", "google/gemini-4-hydrogen"),
						});
						settledLate.resolve();
						resolve({
							output: undefined,
							stoppedEarly: false,
							timedOut: false,
							usage: emptyUsage("review-hydrogen", "google/gemini-4-hydrogen"),
							transcript: liveTranscript,
						});
					};
				});
			},
			(e) => events.push(e),
		);

		expect(res.timedOut).toBe(true);
		expect(res.usage.error).toContain("before the time limit");
		expect(res.transcript).toEqual([{ role: "user", content: "hi" }]);
		expect(events.filter((e) => e.type === "end")).toHaveLength(1);

		releaseInvoke!();
		await settledLate.promise;
		expect(res.transcript).toEqual([{ role: "user", content: "hi" }]);
		expect(events.filter((e) => e.type === "end")).toHaveLength(1);
	});
});
