import { describe, expect, test } from "bun:test";
import { formatToolArgs, neutralizeWorkflowCommands, stopLine, traceLines } from "../src/cli/trace.ts";
import type { TurnEvent } from "../src/core/turn-log.ts";

describe("review trace", () => {
	test("tool calls show the tool and its arguments", () => {
		expect(traceLines({ type: "tool", stage: "review", tool: "read", args: { path: "src/a.cc", offset: 10 } })).toEqual([
			"[review] → read path=src/a.cc offset=10",
		]);
	});

	test("long arguments are clipped", () => {
		const out = formatToolArgs({ pattern: "x".repeat(1000) });
		expect(out.length).toBeLessThan(400);
		expect(out).toContain("more chars");
	});

	test("thought summaries are printed line by line under the stage tag", () => {
		expect(traceLines({ type: "thought", stage: "review", text: "Check the guard.\nThen the caller." })).toEqual([
			"[review] thinking:",
			"[review]   Check the guard.",
			"[review]   Then the caller.",
		]);
	});

	test("a failed turn and its retry show the attempt, the error and the delay", () => {
		const tokens = { input: 0, cache_read: 0, output: 0 };
		const modelLines = (event: TurnEvent) => traceLines({ type: "model", stage: "review", event });
		expect(
			modelLines({ type: "turn", turn: 4, attempt: 2, wait_seconds: 31.5, seconds: 31.5, tokens, error: "503\n::error::x" }),
		).toEqual(["[review] turn 4, attempt 2: waited 31.5s, took 31.5s, tokens 0 in, 0 cached, 0 out, error: 503 ::error::x"]);
		expect(modelLines({ type: "retry", turn: 4, retry: 2, max_retries: 8, delay_seconds: 10, error: "503" })).toEqual([
			"[review] turn 4: retry 2 of 8 in 10s, error: 503",
		]);
		expect(modelLines({ type: "compaction", seconds: 12, tokens, error: "aborted" })).toEqual([
			"[review] context compaction: took 12s, tokens 0 in, 0 cached, 0 out, error: aborted",
		]);
	});

	test("a stopped run says what it was waiting for", () => {
		const at = { turn: 4, attempt: 1 };
		expect(stopLine("SIGTERM", undefined, 0)).toBe("Stopped by SIGTERM before the first model request.");
		expect(stopLine("SIGTERM", { type: "request", ...at, attempt: 3 }, 267)).toBe(
			"Stopped by SIGTERM in turn 4, attempt 3, after 267s without a response.",
		);
		expect(stopLine("SIGTERM", { type: "response", ...at, wait_seconds: 9, tokens: { input: 50, cache_read: 900, output: 70 } }, 40)).toBe(
			"Stopped by SIGTERM in turn 4, which waited 9s and was still writing 40s later, tokens 50 in, 900 cached, 70 out reported so far.",
		);
		expect(stopLine("SIGTERM", { type: "retry", turn: 4, retry: 5, max_retries: 8, delay_seconds: 60, error: "503" }, 12)).toBe(
			"Stopped by SIGTERM in turn 4, 12s into the 60s delay before retry 5.",
		);
		expect(stopLine("SIGTERM", { type: "compaction_start" }, 90)).toBe(
			"Stopped by SIGTERM in a context compaction, after 90s without a result.",
		);
	});

	test("start and end events produce no trace lines", () => {
		expect(traceLines({ type: "start", stage: "review" })).toEqual([]);
	});

	test("workflow commands in model output are neutralised", () => {
		expect(neutralizeWorkflowCommands("::add-mask::secret")).toBe(": :add-mask::secret");
		expect(neutralizeWorkflowCommands("   ::error::x")).toBe("   : :error::x");
		expect(neutralizeWorkflowCommands("##[set-output name=a]b")).toBe("# #[set-output name=a]b");
		expect(neutralizeWorkflowCommands("a :: b")).toBe("a :: b");
		const lines = traceLines({ type: "text", stage: "review", text: "ok\n::stop-commands::tok" });
		expect(lines.every((l) => !/^\s*(::|##\[)/.test(l))).toBe(true);
	});
});
