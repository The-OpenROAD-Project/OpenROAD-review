import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CaseResult, caseUsage } from "../src/bench/bench.ts";
import { compareRuns } from "../src/bench/compare.ts";
import { listCost } from "../src/core/agent.ts";
import { agyModelId, parseAgyStream, relativizePaths } from "../src/core/agy.ts";
import type { RunResult } from "../src/core/schema.ts";

// Trimmed from a real `agy -p --output-format stream-json --json-schema …` run.
const STREAM = [
	'{"event":"init","conversation_id":"c1","init":{"model":"gemini-4-neon-low","tools":["view_file","grep_search"]}}',
	'{"event":"step_update","step_update":{"conversation_id":"c1","step_index":1,"state":"DONE","step_type":"agent_response","usage":{"input_tokens":20762,"output_tokens":93,"thinking_tokens":10,"cache_read_tokens":0}}}',
	'{"event":"step_update","step_update":{"conversation_id":"c1","step_index":2,"state":"ACTIVE","step_type":"tool","tool_name":"view_file"}}',
	'{"event":"step_update","step_update":{"conversation_id":"c1","step_index":2,"state":"DONE","step_type":"tool","tool_name":"view_file","duration_seconds":0.02}}',
	'{"event":"step_update","step_update":{"conversation_id":"c1","step_index":3,"state":"DONE","step_type":"tool","tool_name":"grep_search"}}',
	'{"event":"step_update","step_update":{"conversation_id":"c1","step_index":4,"state":"DONE","step_type":"tool","tool_name":"view_file"}}',
	'{"event":"step_update","step_update":{"conversation_id":"c1","step_index":5,"state":"ACTIVE","step_type":"agent_response","text_delta":"partial"}}',
	"not json",
	'{"event":"result","result":{"conversation_id":"c1","status":"SUCCESS","response":"{}","structured_output":{"summary":"ok","commit_count":2},"usage":{"input_tokens":63145,"output_tokens":664,"thinking_tokens":200,"cache_read_tokens":5000},"denied_actions":[{"action":"command"}]}}',
].join("\n");

describe("agy stream", () => {
	test("counts tools by name and takes the result's usage", () => {
		const p = parseAgyStream(STREAM);
		expect(p.conversationId).toBe("c1");
		expect(p.status).toBe("SUCCESS");
		expect(p.structured).toEqual({ summary: "ok", commit_count: 2 });
		expect(p.tools).toEqual({ view_file: 2, grep_search: 1 });
		expect(p.toolCalls).toBe(3);
		expect({ i: p.input, o: p.output, t: p.thinking, c: p.cacheRead }).toEqual({ i: 63145, o: 664, t: 200, c: 5000 });
		expect(p.denied).toHaveLength(1);
		expect(p.events.some((e) => JSON.stringify(e).includes("text_delta"))).toBe(false);
	});

	test("sums step usage when the run ends without a result event", () => {
		const p = parseAgyStream(STREAM.split("\n").slice(0, 4).join("\n"));
		expect(p.structured).toBeUndefined();
		expect(p.input).toBe(20762);
		expect(p.thinking).toBe(10);
	});

	test("maps model and effort to agy's model id", () => {
		expect(agyModelId("google/gemini-4-neon", "high")).toBe("gemini-4-neon-high");
		expect(agyModelId("gemini-4-argon", "off")).toBe("gemini-4-argon-low");
	});

	test("rewrites checkout paths to repo-relative ones and marks the base side", () => {
		const out = relativizePaths(
			{
				findings: [
					{ locations: [{ file: "C:\\tmp\\or-review-agy-x\\head\\openroad\\rsz\\a.cc", line: 3 }] },
					{ locations: [{ file: "file:///C:/tmp/or-review-agy-x/base/openroad/rsz/a.cc", line: 4 }] },
					{ locations: [{ file: "openroad/rsz/b.cc", line: 5 }] },
				],
			},
			"C:\\tmp\\or-review-agy-x\\head",
			"C:\\tmp\\or-review-agy-x\\base",
		) as { findings: { locations: { file: string; side?: string }[] }[] };
		expect(out.findings.map((f) => f.locations[0])).toEqual([
			{ file: "openroad/rsz/a.cc", line: 3 },
			{ file: "openroad/rsz/a.cc", line: 4, side: "base" },
			{ file: "openroad/rsz/b.cc", line: 5 },
		] as never);
	});
});

test("list-price cost counts uncached input, output with thinking, and cache reads", () => {
	expect(listCost({ input: 3, output: 15, cacheRead: 0.15 }, { input_tokens: 1e6, output_tokens: 2e5, cache_read_tokens: 1e6 })).toBeCloseTo(
		3 + 3 + 0.15,
	);
});

function fakeCase(id: string, engine: "pi" | "agy", hit: boolean, tools: Record<string, number>, cost: number): CaseResult {
	const run = {
		totals: { seconds: 600 },
		usage: [
			{
				stage: "lane:goal",
				model: "m",
				input_tokens: 1000,
				output_tokens: 200,
				thinking_tokens: 50,
				cache_read_tokens: 0,
				cost_usd: cost,
				tool_calls: Object.values(tools).reduce((a, b) => a + b, 0),
				tools,
				seconds: 600,
			},
		],
	} as unknown as RunResult;
	return { id, lane: "core", confidence: "high", engine, mode: "pipeline", hit, reasoning: "r", findings: 2, usage: caseUsage(run), judge_cost_usd: 0.01 };
}

test("bench-compare puts runs side by side, tools included", () => {
	const root = mkdtempSync(join(tmpdir(), "or-review-cmp-"));
	const write = (name: string, rs: CaseResult[]) => {
		mkdirSync(join(root, name));
		writeFileSync(join(root, name, "results.json"), JSON.stringify(rs));
		return join(root, name);
	};
	const pi = write("pi", [fakeCase("a", "pi", true, { read_file: 5, grep: 2 }, 3), fakeCase("b", "pi", false, { read_file: 1 }, 1)]);
	const agy = write("agy", [fakeCase("a", "agy", false, { view_file: 4 }, 2), fakeCase("b", "agy", false, { view_file: 2 }, 2)]);
	const md = compareRuns([pi, agy]);
	expect(md).toContain("| | pi pipeline | agy pipeline |");
	expect(md).toContain("| Recall | **1/2 (50.0%)** | **0/2 (0.0%)** |");
	expect(md).toContain("| Cost per case | $2.00 | $2.00 |");
	expect(md).toContain("| read_file | 6 | 0 |");
	expect(md).toContain("| view_file | 0 | 6 |");
	expect(md).toMatch(/\| a \| core \| \*\*hit\*\*, 2 f, \$3\.00, 10m, 7 tools \| miss/);
});
