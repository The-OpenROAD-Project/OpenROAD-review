import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { reviewTools } from "../src/core/tools.ts";
import { Workspace } from "../src/source/workspace.ts";
import { makeRepo } from "./helpers.ts";

async function execTool(tools: ToolDefinition[], name: string, args: Record<string, unknown>): Promise<string> {
	const tool = tools.find((t) => t.name === name);
	if (!tool) throw new Error(`missing tool ${name}`);
	const res = await tool.execute("call-1", args as never, undefined, undefined, undefined as never);
	return res.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
}

describe("batch tools, 800-line reads, and read deduplication", () => {
	let repo: Awaited<ReturnType<typeof makeRepo>>;
	let ws: Workspace;

	beforeAll(async () => {
		repo = await makeRepo();
		ws = await Workspace.create({ repoPath: repo.dir, base: repo.base, head: repo.head });
	});

	afterAll(async () => {
		await ws.dispose();
		rmSync(repo.dir, { recursive: true, force: true });
	});

	test("read_file delivers 800 lines in one call and caps an 805-line file at line 800", async () => {
		const tools = reviewTools(ws, { exclude: [], allowExec: false, skills: [], trustSide: "base" });
		const body = Array.from({ length: 805 }, (_, i) => `l${i + 1}`).join("\n");
		ws.writeFile("long.txt", `${body}\n`);

		const out = await execTool(tools, "read_file", { path: "long.txt" });
		expect(out).toContain("lines 1-800 of 805:");
		expect(out).toContain("800  l800");
		expect(out).not.toContain("801  l801");
		expect(out).toContain("start_line=801");

		// A second read for 1-900 is covered by the 800-line cap; lines 801-805 are not.
		expect(await execTool(tools, "read_file", { path: "long.txt", start_line: 1, end_line: 900 })).toContain(
			"already read",
		);
		expect(await execTool(tools, "read_file", { path: "long.txt", start_line: 801, end_line: 805 })).toContain(
			"805  l805",
		);
	});

	test("deduplicates repeated reads, enforces sequential mutation tools, and clears cache on compaction", async () => {
		let resetCache: (() => void) | undefined;
		const tools = reviewTools(ws, {
			exclude: [],
			allowExec: true,
			skills: [],
			trustSide: "base",
			registerReadCacheReset: (fn) => {
				resetCache = fn;
			},
		});

		for (const name of ["run_command", "write_file", "edit_file"]) {
			expect(tools.find((t) => t.name === name)?.executionMode).toBe("sequential");
		}

		ws.writeFile("note.txt", "line1\nline2\n");
		const first = await execTool(tools, "read_files", {
			requests: [
				{ path: "openroad/rsz/src/Resizer.cc", start_line: 1, end_line: 10 },
				{ path: "note.txt" },
				// Exact duplicate in the same batch is collapsed.
				{ path: "./note.txt" },
			],
		});
		expect(first).toContain("int a = w * h;");
		expect(first.match(/note\.txt @ head/g)?.length).toBe(1);

		// Covered subrange returns compact pointer; past-EOF returns line count instead of already read.
		const dup = await execTool(tools, "read_file", {
			path: "openroad/rsz/src/Resizer.cc",
			start_line: 3,
			end_line: 8,
		});
		expect(dup).toContain("already read");
		expect(dup).not.toContain("int a = w * h;");
		expect(await execTool(tools, "read_file", { path: "note.txt", start_line: 50 })).toContain("has only 2 lines");

		// force=true and base side bypass head cache.
		expect(
			await execTool(tools, "read_file", {
				path: "openroad/rsz/src/Resizer.cc",
				start_line: 3,
				end_line: 8,
				force: true,
			}),
		).toContain("int a = w * h;");
		expect(
			await execTool(tools, "read_file", {
				path: "openroad/rsz/src/Resizer.cc",
				start_line: 1,
				end_line: 6,
				side: "base",
			}),
		).toContain("return w * h;");

		// edit_file (with internal /./ path), write_file, and run_command invalidate head cache while keeping base cache.
		ws.writeFile("sub/item.txt", "orig\n");
		expect(await execTool(tools, "read_file", { path: "sub/item.txt" })).toContain("orig");
		await execTool(tools, "edit_file", { path: "sub/./item.txt", old_string: "orig", new_string: "changed" });
		expect(await execTool(tools, "read_file", { path: "sub/item.txt" })).toContain("changed");

		await execTool(tools, "edit_file", { path: "./note.txt", old_string: "line1", new_string: "edited1" });
		expect(await execTool(tools, "read_file", { path: "note.txt" })).toContain("edited1");

		await execTool(tools, "write_file", { path: "./note.txt", content: "written1\nline2\n" });
		expect(await execTool(tools, "read_file", { path: "note.txt" })).toContain("written1");

		await execTool(tools, "run_command", { command: "printf 'shell1\\n' > note.txt" });
		expect(await execTool(tools, "read_file", { path: "note.txt" })).toContain("shell1");

		// Prove BOTH head:note.txt and base:Resizer.cc are actively cached right before compaction reset.
		expect(await execTool(tools, "read_file", { path: "note.txt" })).toContain("already read");
		expect(
			await execTool(tools, "read_file", {
				path: "openroad/rsz/src/Resizer.cc",
				start_line: 1,
				end_line: 6,
				side: "base",
			}),
		).toContain("already read");

		resetCache!();
		expect(await execTool(tools, "read_file", { path: "note.txt" })).toContain("shell1");
		expect(
			await execTool(tools, "read_file", {
				path: "openroad/rsz/src/Resizer.cc",
				start_line: 1,
				end_line: 6,
				side: "base",
			}),
		).toContain("return w * h;");
	});

	test("read_files water-fills mixed batches, cuts at line boundaries without hiding unread tails, handles 20 files, and isolates errors", async () => {
		const tools = reviewTools(ws, { exclude: [], allowExec: false, skills: [], trustSide: "base" });

		// Mixed-size batch: one 600-line (~22 KB) file + three tiny files must deliver all 600 lines uncut!
		const med = Array.from({ length: 600 }, (_, i) => `int v_${i + 1} = ${i + 1}; // pad1234567890`).join("\n");
		ws.writeFile("med.cc", `${med}\n`);
		ws.writeFile("tiny1.h", "int t1 = 1;\n");
		ws.writeFile("tiny2.h", "int t2 = 2;\n");
		ws.writeFile("tiny3.h", "int t3 = 3;\n");
		const mixedSize = await execTool(tools, "read_files", {
			requests: [{ path: "med.cc" }, { path: "tiny1.h" }, { path: "tiny2.h" }, { path: "tiny3.h" }],
		});
		expect(mixedSize).toContain("lines 1-600 of 600:");
		expect(mixedSize).toContain("600  int v_600 = 600;");

		// Single-read and batch EOF refit on whole files with varied line lengths must cut at clean line boundaries with matching headers.
		const variedSingle = Array.from(
			{ length: 700 },
			(_, i) => `// L${i + 1} ${"v".repeat(55 + ((i * 19) % 45))}`,
		).join("\n");
		ws.writeFile("varied_single.cc", `${variedSingle}\n`);
		const singleCut = await execTool(tools, "read_file", { path: "varied_single.cc" });
		const singleHdr = singleCut.match(/lines 1-(\d+) of 700:/);
		expect(singleHdr).not.toBeNull();
		const singleEnd = Number(singleHdr![1]);
		expect(singleEnd).toBeLessThan(700);
		expect(singleCut).toContain(`read on with start_line=${singleEnd + 1}`);
		expect(singleCut).not.toContain("output truncated after");

		// Batch-only truncation: two 800-line ~45 KB EOF files (under 48 KB single-read cap), together > 60 KB.
		const bigA = Array.from({ length: 800 }, (_, i) => `// pad-${"x".repeat(38 + (i % 13))} line ${i + 1}`).join("\n");
		const bigB = Array.from({ length: 800 }, (_, i) => `// pad-${"y".repeat(38 + (i % 13))} line ${i + 1}`).join("\n");
		ws.writeFile("trunc_a.cc", `${bigA}\n`);
		ws.writeFile("trunc_b.cc", `${bigB}\n`);

		const batched = await execTool(tools, "read_files", {
			requests: [{ path: "trunc_a.cc" }, { path: "trunc_b.cc" }],
		});
		const batchHdrA = batched.match(/trunc_a\.cc @ head \([0-9a-f]+\), lines 1-(\d+) of 800:/);
		expect(batchHdrA).not.toBeNull();
		const endA = Number(batchHdrA![1]);
		expect(endA).toBeLessThan(800);
		expect(batched).toContain(`read on with start_line=${endA + 1}`);
		expect(batched).not.toContain("output truncated after");
		expect(batched).not.toContain("line 800");

		// Follow-up read of the omitted tail must return actual lines, not "already read".
		const tail = await execTool(tools, "read_file", { path: "trunc_a.cc", start_line: endA + 1, end_line: 800 });
		expect(tail).toContain("line 800");
		expect(tail).not.toContain("already read");

		// 20-file large batch: stays within 60,000 chars and still delivers the 20th file's header.
		const twentyReqs: { path: string }[] = [];
		const fourKb = Array.from({ length: 80 }, (_, i) => `// f-line-${i + 1} ${"z".repeat(38)}`).join("\n");
		for (let i = 1; i <= 20; i++) {
			const name = `batch_${i}.cc`;
			ws.writeFile(name, `${fourKb}\n`);
			twentyReqs.push({ path: name });
		}
		const twentyOut = await execTool(tools, "read_files", { requests: twentyReqs });
		expect(twentyOut.length).toBeLessThanOrEqual(60_000);
		expect(twentyOut).toContain("batch_1.cc @ head");
		expect(twentyOut).toContain("batch_20.cc @ head");

		// A bad path in a batch returns an inline error while still delivering valid siblings.
		const withErr = await execTool(tools, "read_files", {
			requests: [{ path: "README.md" }, { path: "../escape.txt" }],
		});
		expect(withErr).toContain("test repo");
		expect(withErr).toContain("read_files error for ../escape.txt");
	});

	test("batch_grep runs multiple searches in parallel and isolates invalid queries", async () => {
		const tools = reviewTools(ws, { exclude: [], allowExec: false, skills: [], trustSide: "base" });
		const out = await execTool(tools, "batch_grep", {
			queries: [
				{ pattern: "sum \\+=", path_glob: "openroad/**" },
				{ pattern: "test repo", fixed_string: true },
				{ pattern: "foo", path_glob: "../bad" },
			],
		});
		expect(out).toContain("openroad/rsz/src/Resizer.cc:12:  for (int x : v) sum += x;");
		expect(out).toContain("README.md:1:test repo");
		expect(out).toContain("grep error:");
	});
});
