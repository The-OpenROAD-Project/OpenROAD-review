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
import type { Side } from "../source/repo-view.ts";
import { DEFAULT_CMD_TIMEOUT_MS, MAX_CMD_TIMEOUT_MS, type Workspace } from "../source/workspace.ts";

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
}

export function reviewTools(workspace: Workspace, opts: ToolOptions): ToolDefinition[] {
	const side = (s?: Side) => s ?? "head";
	const view = workspace.view;

	const tools: ToolDefinition[] = [
		defineTool({
			name: "read_file",
			label: "Read file",
			description:
				"Read a file at head (checked-out branch) or base with line numbers. Read 150-300 line windows; batch several reads in one turn.",
			parameters: Type.Object({
				path: Type.String({ description: "Repo-relative path" }),
				start_line: Type.Optional(Type.Integer({ minimum: 1 })),
				end_line: Type.Optional(Type.Integer({ minimum: 1 })),
				side: SideParam,
			}),
			execute: async (_id, p) => text(await workspace.readFile(p.path, side(p.side), p.start_line ?? 1, p.end_line)),
		}),
		defineTool({
			name: "grep",
			label: "Grep",
			description:
				"Search file contents at head or base (git grep, extended regex). Use path_glob to scope. Returns path:line:text.",
			parameters: Type.Object({
				pattern: Type.String(),
				path_glob: Type.Optional(Type.String()),
				fixed_string: Type.Optional(Type.Boolean()),
				ignore_case: Type.Optional(Type.Boolean()),
				context: Type.Optional(Type.Integer({ minimum: 0, maximum: 5 })),
				max_results: Type.Optional(Type.Integer({ minimum: 1, maximum: 500 })),
				side: SideParam,
			}),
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
				execute: async (_id, p) =>
					text(
						await workspace.runCommand(
							p.command,
							p.timeout_seconds ? p.timeout_seconds * 1000 : DEFAULT_CMD_TIMEOUT_MS,
						),
					),
			}) as ToolDefinition,
			defineTool({
				name: "write_file",
				label: "Write file",
				description:
					"Write a temporary file (e.g. a small reproducer test) inside the isolated checkout. Use ONLY when needed to verify a suspected bug.",
				parameters: Type.Object({
					path: Type.String({ description: "Repo-relative path inside the checkout" }),
					content: Type.String(),
				}),
				execute: async (_id, p) => {
					try {
						return text(workspace.writeFile(p.path, p.content));
					} catch (err) {
						return text(`write_file failed: ${err instanceof Error ? err.message : String(err)}`);
					}
				},
			}) as ToolDefinition,
			defineTool({
				name: "edit_file",
				label: "Edit file",
				description:
					"Replace an exact unique string in a file inside the isolated checkout. Use ONLY when needed to test a hypothesis or reproducer.",
				parameters: Type.Object({
					path: Type.String({ description: "Repo-relative path inside the checkout" }),
					old_string: Type.String(),
					new_string: Type.String(),
				}),
				execute: async (_id, p) => {
					try {
						return text(workspace.editFile(p.path, p.old_string, p.new_string));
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
