import { describe, expect, test } from "bun:test";
import { formatToolArgs, neutralizeWorkflowCommands, tierNote, traceLines } from "../src/cli/trace.ts";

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

test("the tier note counts model calls by the tier Google used", () => {
	expect(tierNote({ service_tiers: { priority: 20, standard: 2 } })).toBe(", tier priority 20, standard 2");
	expect(tierNote({})).toBe("");
});
