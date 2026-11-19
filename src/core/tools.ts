/**
 * The tools a review agent gets: read-only views of the change's two
 * revisions, plus `submit`, through which it hands back its structured result.
 * There is no shell, no write and no network.
 */
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { type Static, type TSchema, Type } from "typebox";
import { Value } from "typebox/value";
import type { RepoView, Side } from "../source/repo-view.ts";

const SideParam = Type.Optional(
	Type.Union([Type.Literal("head"), Type.Literal("base")], {
		description: "head = the change applied (default); base = before the change.",
	}),
);

function text(t: string) {
	return { content: [{ type: "text" as const, text: t }], details: {} };
}

export interface ToolOptions {
	/** Only the goal lane may read the change's own commit messages. */
	showPrMessages: boolean;
	exclude: string[];
}

export function repoTools(view: RepoView, opts: ToolOptions): ToolDefinition[] {
	const side = (s?: Side) => s ?? "head";
	// Lanes other than goal see history only up to the base, so PR commit subjects stay out.
	const logSide = (s?: Side): Side => (opts.showPrMessages ? side(s) : "base");
	return [
		defineTool({
			name: "read_file",
			label: "Read file",
			description:
				"Read a file at head or base with line numbers. Read 150-300 line windows; batch several reads in one turn.",
			parameters: Type.Object({
				path: Type.String({ description: "Repo-relative path" }),
				start_line: Type.Optional(Type.Integer({ minimum: 1 })),
				end_line: Type.Optional(Type.Integer({ minimum: 1 })),
				side: SideParam,
			}),
			execute: async (_id, p) => text(await view.readFile(p.path, side(p.side), p.start_line ?? 1, p.end_line)),
		}),
		defineTool({
			name: "grep",
			label: "Grep",
			description:
				"Search file contents at head or base (git grep, extended regex). Use path_glob to scope, e.g. 'openroad/rsz/**'. Returns path:line:text.",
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
			description: "List files whose repo-relative path matches a glob, e.g. '**/dbInsertBuffer*'.",
			parameters: Type.Object({ glob: Type.String(), side: SideParam }),
			execute: async (_id, p) => text(await view.findFiles(p.glob, side(p.side))),
		}),
		defineTool({
			name: "list_dir",
			label: "List directory",
			description: "List one directory level. Directories end with '/'. Empty path = repo root.",
			parameters: Type.Object({ path: Type.String(), side: SideParam }),
			execute: async (_id, p) => text(await view.listDir(p.path, side(p.side))),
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
			description: opts.showPrMessages
				? "Commit history (newest first), optionally for one path."
				: "Commit history before the change (newest first), optionally for one path.",
			parameters: Type.Object({
				path: Type.Optional(Type.String()),
				max_count: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
				side: SideParam,
			}),
			execute: async (_id, p) => text(await view.log({ path: p.path, maxCount: p.max_count, side: logSide(p.side) })),
		}),
		defineTool({
			name: "git_show",
			label: "Git show",
			description: "Show a commit (message, stat, patch) or a file at any revision with 'rev:path'.",
			parameters: Type.Object({ spec: Type.String({ description: "A commit sha, or rev:path" }) }),
			execute: async (_id, p) => text(await view.show(p.spec, opts.showPrMessages)),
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
