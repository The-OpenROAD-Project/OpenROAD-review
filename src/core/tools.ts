/**
 * The tools the solo review agent gets:
 * - Default (`read-only`): workspace & git inspection tools plus `read_skill`
 *   (when on-demand skills remain) and `submit`. No shell, no write, no network.
 * - Opt-in local mode (`--allow-exec`): adds `run_command`, `write_file`, and
 *   `edit_file` rooted in the isolated branch checkout (not OS-sandboxed;
 *   never use on untrusted PRs). Hard-blocked in CI.
 */
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { type Static, type TSchema, Type } from "typebox";
import { Value } from "typebox/value";
import type { RepoSkill } from "../source/repo-context.ts";
import { type FileSlice, fitFileSlice, MAX_READ_LINES, normalizePath, type Side, truncate } from "../source/repo-view.ts";
import { DEFAULT_CMD_TIMEOUT_MS, MAX_CMD_TIMEOUT_MS, type Workspace } from "../source/workspace.ts";

const MAX_BATCH_OUTPUT_CHARS = 60_000;

interface SeenRead {
	start: number;
	end: number;
	total: number;
}

/**
 * Water-filling budget allocator: items that fit within the current fair share
 * keep their full length, and unused budget redistributes to larger items.
 */
function allocateBatchBudgets(lengths: number[], totalBudget: number): number[] {
	const n = lengths.length;
	if (n === 0) return [];
	const budgets = new Array<number>(n).fill(0);
	const remaining = new Set<number>(lengths.map((_, i) => i));
	let budgetLeft = Math.max(n, totalBudget);

	while (remaining.size > 0) {
		const share = Math.floor(budgetLeft / remaining.size);
		let settledAny = false;
		for (const i of [...remaining]) {
			if (lengths[i]! <= share) {
				budgets[i] = lengths[i]!;
				budgetLeft -= lengths[i]!;
				remaining.delete(i);
				settledAny = true;
			}
		}
		if (!settledAny) {
			const even = Math.max(1, Math.floor(budgetLeft / remaining.size));
			for (const i of remaining) budgets[i] = even;
			break;
		}
	}
	return budgets;
}

const SideParam = Type.Optional(
	Type.Union([Type.Literal("head"), Type.Literal("base")], {
		description: "head = the checked-out change (default); base = before the change.",
	}),
);

function text(t: string) {
	return { content: [{ type: "text" as const, text: t }], details: {} };
}

/** Returns true when running inside a CI environment where exec/write tools must never be enabled. */
export function isCiEnvironment(env: NodeJS.ProcessEnv = process.env): boolean {
	const truthy = (v?: string) => !!v && !["0", "false", "no"].includes(v.trim().toLowerCase());
	return truthy(env.CI) || truthy(env.GITHUB_ACTIONS);
}

/** Hard safety rail: refuses `--allow-exec` in CI environments to prevent prompt-injection RCE. */
export function assertLocalExecAllowed(env: NodeJS.ProcessEnv = process.env): void {
	if (isCiEnvironment(env)) {
		throw new Error(
			"Refusing --allow-exec in CI (CI/GITHUB_ACTIONS is set). Write and execution tools are strictly local-only to prevent prompt injection.",
		);
	}
}

export interface ToolOptions {
	exclude: string[];
	allowExec: boolean;
	skills: RepoSkill[];
	trustSide: Side;
	/** Optional registrar receiving a callback to clear the per-session read deduplication cache (e.g. after compaction). */
	registerReadCacheReset?: (reset: () => void) => void;
}

export function reviewTools(workspace: Workspace, opts: ToolOptions): ToolDefinition[] {
	const side = (s?: Side) => s ?? "head";
	const view = workspace.view;

	const seenReads = new Map<string, SeenRead[]>();
	let headEpoch = 0;
	opts.registerReadCacheReset?.(() => {
		seenReads.clear();
		headEpoch++;
	});

	function invalidateHeadReads(): void {
		headEpoch++;
		for (const k of [...seenReads.keys()]) {
			if (k.startsWith("head:")) seenReads.delete(k);
		}
	}

	function recordRead(key: string, entry: SeenRead, capturedEpoch: number): void {
		if (key.startsWith("head:") && capturedEpoch !== headEpoch) return;
		const list = seenReads.get(key) ?? [];
		list.push(entry);
		seenReads.set(key, list);
	}

	async function prepareRead(p: {
		path: string;
		start_line?: number;
		end_line?: number;
		side?: Side;
		force?: boolean;
	}): Promise<{ slice: FileSlice; key?: string; epoch: number }> {
		const targetSide = side(p.side);
		const rel = normalizePath(p.path);
		const key = `${targetSide}:${rel}`;
		const reqStart = Math.max(1, p.start_line ?? 1);
		const capturedEpoch = headEpoch;
		if (!p.force) {
			const prior = seenReads.get(key);
			if (prior) {
				const cover = prior.find((r) => {
					if (reqStart > r.total) return false;
					if (p.end_line !== undefined && p.end_line < reqStart) return false;
					const effectiveEnd = Math.min(
						p.end_line ?? Number.POSITIVE_INFINITY,
						reqStart + MAX_READ_LINES - 1,
						r.total,
					);
					return r.start <= reqStart && r.end >= effectiveEnd;
				});
				if (cover) {
					return {
						slice: {
							text: `[already read ${rel} @ ${targetSide} lines ${cover.start}-${cover.end} earlier in this session; refer to the earlier tool output, or pass force=true to re-read]`,
							truncated: false,
						},
						epoch: capturedEpoch,
					};
				}
			}
		}
		const slice = await workspace.readFileSlice(p.path, targetSide, reqStart, p.end_line);
		return { slice, key: slice.range ? key : undefined, epoch: capturedEpoch };
	}

	const ReadRequestSchema = Type.Object({
		path: Type.String({ description: "Repo-relative path" }),
		start_line: Type.Optional(Type.Integer({ minimum: 1 })),
		end_line: Type.Optional(Type.Integer({ minimum: 1 })),
		side: SideParam,
		force: Type.Optional(Type.Boolean({ description: "Re-read even if this range was already read earlier in this session." })),
	});

	const GrepQuerySchema = Type.Object({
		pattern: Type.String(),
		path_glob: Type.Optional(Type.String()),
		fixed_string: Type.Optional(Type.Boolean()),
		ignore_case: Type.Optional(Type.Boolean()),
		context: Type.Optional(Type.Integer({ minimum: 0, maximum: 5 })),
		max_results: Type.Optional(Type.Integer({ minimum: 1, maximum: 500 })),
		side: SideParam,
	});

	const tools: ToolDefinition[] = [
		defineTool({
			name: "read_file",
			label: "Read file",
			description:
				"Read a file at head (checked-out branch) or base with line numbers. Whole files up to 800 lines can be read at once; prefer `read_files` when reading multiple files or ranges.",
			parameters: ReadRequestSchema,
			execute: async (_id, p) => {
				const res = await prepareRead(p);
				if (res.key && res.slice.range && !res.slice.truncated) {
					recordRead(res.key, res.slice.range, res.epoch);
				}
				return text(res.slice.text);
			},
		}),
		defineTool({
			name: "read_files",
			label: "Read multiple files",
			description:
				"Read up to 20 files or line ranges in a single parallel tool call (up to 800 lines per request, sharing a 60,000-char response budget). Prefer this over multiple separate `read_file` calls.",
			parameters: Type.Object({
				requests: Type.Array(ReadRequestSchema, { minItems: 1, maxItems: 20 }),
			}),
			execute: async (_id, p) => {
				const sep = "\n\n---\n\n";
				// Deduplicate identical requests within one batch so duplicates do not shrink sibling shares.
				const unique: typeof p.requests = [];
				const seenInBatch = new Set<string>();
				for (const req of p.requests) {
					let normPath = req.path;
					try {
						normPath = normalizePath(req.path);
					} catch {
						// Invalid path handled per-item below.
					}
					const sig = `${side(req.side)}:${normPath}:${req.start_line ?? ""}:${req.end_line ?? ""}:${Boolean(req.force)}`;
					if (seenInBatch.has(sig)) continue;
					seenInBatch.add(sig);
					unique.push(req);
				}

				const settled = await Promise.all(
					unique.map(async (req) => {
						try {
							return await prepareRead(req);
						} catch (err) {
							return {
								slice: {
									text: `read_files error for ${req.path}: ${err instanceof Error ? err.message : String(err)}`,
									truncated: false,
								},
								epoch: headEpoch,
							};
						}
					}),
				);

				const sepBudget = Math.max(0, settled.length - 1) * sep.length;
				const truncateMargin = settled.length * 90;
				const budgets = allocateBatchBudgets(
					settled.map((s) => s.slice.text.length),
					Math.max(settled.length, MAX_BATCH_OUTPUT_CHARS - sepBudget - truncateMargin),
				);
				const fitted = settled.map((item, i) => ({
					...item,
					slice: fitFileSlice(item.slice, budgets[i]!),
				}));
				const joined = fitted.map((item) => item.slice.text).join(sep);
				const output = truncate(joined, MAX_BATCH_OUTPUT_CHARS);
				if (output === joined) {
					for (const item of fitted) {
						if (item.key && item.slice.range && !item.slice.truncated) {
							recordRead(item.key, item.slice.range, item.epoch);
						}
					}
				}
				return text(output);
			},
		}),
		defineTool({
			name: "grep",
			label: "Grep",
			description:
				"Search file contents at head or base (git grep, extended regex). Use path_glob to scope. Returns path:line:text. Prefer `batch_grep` when running several searches.",
			parameters: GrepQuerySchema,
			execute: async (_id, p) =>
				text(
					await view.grep(p.pattern, side(p.side), {
						pathGlob: p.path_glob,
						fixed: p.fixed_string,
						ignoreCase: p.ignore_case,
						context: p.context,
						maxResults: p.max_results,
					}),
				),
		}),
		defineTool({
			name: "batch_grep",
			label: "Batch grep",
			description:
				"Run up to 10 `grep` queries in parallel in a single tool call. Prefer this over sequential `grep` calls.",
			parameters: Type.Object({
				queries: Type.Array(GrepQuerySchema, { minItems: 1, maxItems: 10 }),
			}),
			execute: async (_id, p) => {
				const raw = await Promise.all(
					p.queries.map(async (q) => {
						const targetSide = side(q.side);
						const header = `### grep /${q.pattern}/ @ ${targetSide}${q.path_glob ? ` (${q.path_glob})` : ""}`;
						try {
							const out = await view.grep(q.pattern, targetSide, {
								pathGlob: q.path_glob,
								fixed: q.fixed_string,
								ignoreCase: q.ignore_case,
								context: q.context,
								maxResults: q.max_results,
							});
							return { header, body: out };
						} catch (err) {
							return { header, body: `grep error: ${err instanceof Error ? err.message : String(err)}` };
						}
					}),
				);
				const headerOverhead = raw.reduce((n, r) => n + r.header.length + 3, 0) + raw.length * 90;
				const budgets = allocateBatchBudgets(
					raw.map((r) => r.body.length),
					Math.max(raw.length, MAX_BATCH_OUTPUT_CHARS - headerOverhead),
				);
				const results = raw.map((r, i) => `${r.header}\n${truncate(r.body, budgets[i]!)}`);
				return text(truncate(results.join("\n\n"), MAX_BATCH_OUTPUT_CHARS));
			},
		}),
		defineTool({
			name: "find_files",
			label: "Find files",
			description: "List files whose repo-relative path matches a glob.",
			parameters: Type.Object({ glob: Type.String(), side: SideParam }),
			execute: async (_id, p) => text(await view.findFiles(p.glob, side(p.side))),
		}),
		defineTool({
			name: "list_dir",
			label: "List directory",
			description: "List one directory level. Directories end with '/'. Empty path = repo root.",
			parameters: Type.Object({ path: Type.String(), side: SideParam }),
			execute: async (_id, p) => text(await workspace.listDir(p.path, side(p.side))),
		}),
		defineTool({
			name: "pr_diff",
			label: "Change diff",
			description: "The change's diff (base → head), for one path or the whole change.",
			parameters: Type.Object({ path: Type.Optional(Type.String()) }),
			execute: async (_id, p) => {
				const d = await view.diff(p.path, opts.exclude);
				return text(d.length > 60_000 ? `${d.slice(0, 60_000)}\n[diff truncated; ask for one path]` : d || "No diff.");
			},
		}),
		defineTool({
			name: "git_log",
			label: "Git log",
			description: "Commit history (newest first), optionally for one path.",
			parameters: Type.Object({
				path: Type.Optional(Type.String()),
				max_count: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
				side: SideParam,
			}),
			execute: async (_id, p) => text(await view.log({ path: p.path, maxCount: p.max_count, side: side(p.side) })),
		}),
		defineTool({
			name: "git_show",
			label: "Git show",
			description:
				"Show a commit (message, stat, patch) or a file at any revision with 'rev:path'. Messages of the change's own commits are hidden; review them by their code.",
			parameters: Type.Object({ spec: Type.String({ description: "A commit sha, or rev:path" }) }),
			execute: async (_id, p) => text(await view.show(p.spec, false)),
		}),
		defineTool({
			name: "git_blame",
			label: "Git blame",
			description: "Blame a line range (at most 200 lines) to see when and by whom lines were written.",
			parameters: Type.Object({
				path: Type.String(),
				start_line: Type.Integer({ minimum: 1 }),
				end_line: Type.Integer({ minimum: 1 }),
				side: SideParam,
			}),
			execute: async (_id, p) => text(await view.blame(p.path, p.start_line, p.end_line, side(p.side))),
		}),
	] as ToolDefinition[];

	if (opts.skills.length > 0) {
		const byName = new Map(opts.skills.map((s) => [s.name.toLowerCase(), s]));
		tools.push(
			defineTool({
				name: "read_skill",
				label: "Read repository skill",
				description: `Load a repository skill's instructions (read from ${opts.trustSide}). Available: ${opts.skills.map((s) => s.name).join(", ")}.`,
				parameters: Type.Object({
					name: Type.String({ description: "Skill name from the Repository skills list" }),
				}),
				execute: async (_id, p) => {
					const skill = byName.get(p.name.trim().toLowerCase());
					if (!skill) {
						return text(`Unknown skill "${p.name}". Available skills: ${opts.skills.map((s) => s.name).join(", ")}.`);
					}
					const extra = skill.extraFiles.length
						? `\n\nReference files in this skill (read with read_file side="${opts.trustSide}"):\n${skill.extraFiles.map((f) => `- ${f}`).join("\n")}`
						: "";
					return text(`# Skill: ${skill.name} (${skill.path} @ ${opts.trustSide})\n\n${skill.body}${extra}`);
				},
			}) as ToolDefinition,
		);
	}

	if (opts.allowExec) {
		tools.push(
			defineTool({
				name: "run_command",
				label: "Run command",
				executionMode: "sequential",
				description:
					"Run a shell command inside the isolated checkout. Use ONLY when static code reading cannot resolve a concrete question. Avoid slow full builds or broad test suites; prefer targeted checks or small reproducers.",
				parameters: Type.Object({
					command: Type.String({ description: "Shell command to execute inside the checkout directory" }),
					timeout_seconds: Type.Optional(
						Type.Integer({
							minimum: 1,
							maximum: Math.floor(MAX_CMD_TIMEOUT_MS / 1000),
							description: `Timeout in seconds (default ${Math.floor(DEFAULT_CMD_TIMEOUT_MS / 1000)}).`,
						}),
					),
				}),
				execute: async (_id, p) => {
					try {
						return text(
							await workspace.runCommand(
								p.command,
								p.timeout_seconds ? p.timeout_seconds * 1000 : DEFAULT_CMD_TIMEOUT_MS,
							),
						);
					} finally {
						// Shell commands can modify or create files inside the checkout.
						invalidateHeadReads();
					}
				},
			}) as ToolDefinition,
			defineTool({
				name: "write_file",
				label: "Write file",
				executionMode: "sequential",
				description:
					"Write a temporary file (e.g. a small reproducer test) inside the isolated checkout. Use ONLY when needed to verify a suspected bug.",
				parameters: Type.Object({
					path: Type.String({ description: "Repo-relative path inside the checkout" }),
					content: Type.String(),
				}),
				execute: async (_id, p) => {
					try {
						const out = workspace.writeFile(p.path, p.content);
						headEpoch++;
						seenReads.delete(`head:${normalizePath(p.path)}`);
						return text(out);
					} catch (err) {
						return text(`write_file failed: ${err instanceof Error ? err.message : String(err)}`);
					}
				},
			}) as ToolDefinition,
			defineTool({
				name: "edit_file",
				label: "Edit file",
				executionMode: "sequential",
				description:
					"Replace an exact unique string in a file inside the isolated checkout. Use ONLY when needed to test a hypothesis or reproducer.",
				parameters: Type.Object({
					path: Type.String({ description: "Repo-relative path inside the checkout" }),
					old_string: Type.String(),
					new_string: Type.String(),
				}),
				execute: async (_id, p) => {
					try {
						const out = workspace.editFile(p.path, p.old_string, p.new_string);
						headEpoch++;
						seenReads.delete(`head:${normalizePath(p.path)}`);
						return text(out);
					} catch (err) {
						return text(`edit_file failed: ${err instanceof Error ? err.message : String(err)}`);
					}
				},
			}) as ToolDefinition,
		);
	}

	return tools;
}

/** The `submit` tool. The first valid call is the stage's result. */
export function submitTool<S extends TSchema>(
	schema: S,
	description: string,
	check?: (value: Static<S>) => string | undefined,
): { tool: ToolDefinition; result: () => Static<S> | undefined } {
	let submitted: Static<S> | undefined;
	const tool = defineTool({
		name: "submit",
		label: "Submit result",
		description: `${description} Call it exactly once, when you are done. Your answer is what you pass here, not your prose.`,
		parameters: schema,
		execute: async (_id, params) => {
			if (submitted !== undefined) return text("Already submitted. Stop now.");
			if (!Value.Check(schema, params)) {
				const errors = [...Value.Errors(schema, params)].slice(0, 8).map((e) => `${e.instancePath || "/"}: ${e.message}`);
				return text(`Rejected, fix and call submit again:\n${errors.join("\n")}`);
			}
			const problem = check?.(params as Static<S>);
			if (problem) return text(`Rejected, fix and call submit again: ${problem}`);
			submitted = params as Static<S>;
			return text("Submitted. Stop now; do not write anything else.");
		},
	}) as ToolDefinition;
	return { tool, result: () => submitted };
}
