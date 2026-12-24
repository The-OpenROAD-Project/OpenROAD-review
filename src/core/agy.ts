/**
 * The agy engine: runs the solo reviewer with Google's Antigravity CLI (`agy -p`)
 * instead of a pi session, kept as a benchmarking option (`--engine agy`).
 *
 * - Code: agy works on real files with its own tools, so the engine checks out
 *   base and head as two detached worktrees in a temp dir and removes them on
 *   `dispose()`. The head worktree leaves out agent instruction files, which agy
 *   would otherwise load from its workspace (see `create`).
 * - History: the terminal is allowed only the read-only git commands in
 *   `agy-git.ts`, matching pi's read-only git tools.
 * - Billing: always the Gemini API key (`modelProvider: "gemini"` plus
 *   `GEMINI_API_KEY`), the same key and prices as pi.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Static, TSchema } from "typebox";
import { Value } from "typebox/value";
import { git } from "../source/git.ts";
import { type Engine, emptyUsage, listCost, pricesFor, type StageEvent, type StageRun, type StageSpec } from "./agent.ts";
import { GIT_READ_RULE } from "./agy-git.ts";

/** Session-only settings: bill the Gemini API key, and allow only read-only git in the terminal. */
const SETTINGS = JSON.stringify({ modelProvider: "gemini", permissions: { allow: [GIT_READ_RULE] } });
/** Retries after a rejected result or a refused command, in the same conversation. */
const NUDGES = 4;
const ALLOWED_COMMANDS =
	"Only these terminal commands are allowed, with plain options: `git log`, `git show`, `git diff`, `git blame`, `git grep`. No pipes, redirects, `;`/`&&`, `--output`, `--all` or other commands.";

/** Paths agent CLIs load as instructions or configuration from their workspace. */
export const AGENT_FILE_PATTERN = /(^|\/)((AGENTS|GEMINI|CLAUDE)\.md$|\.(agents?|gemini|claude|antigravity)\/)/i;

/**
 * A detached worktree of `head` with every file matching AGENT_FILE_PATTERN
 * marked skip-worktree and never written to disk.
 */
export async function addHeadWorktreeWithoutAgentFiles(repoPath: string, dir: string, head: string): Promise<string[]> {
	await git(repoPath, ["worktree", "add", "--quiet", "--detach", "--no-checkout", dir, head]);
	await git(dir, ["read-tree", "HEAD"]);
	const hidden = (await git(dir, ["ls-files", "-z"])).split("\0").filter((p) => p && AGENT_FILE_PATTERN.test(p));
	for (let i = 0; i < hidden.length; i += 200) {
		await git(dir, ["update-index", "--skip-worktree", "--", ...hidden.slice(i, i + 200)]);
	}
	await git(dir, ["checkout-index", "--all", "--quiet"]);
	return hidden;
}

/** "google/gemini-4-neon" at "high" → agy's "gemini-4-neon-high". */
export function agyModelId(model: string, thinking: string): string {
	const id = model.includes("/") ? model.slice(model.indexOf("/") + 1) : model;
	return `${id}-${thinking === "off" ? "low" : thinking}`;
}

export interface AgyRunParse {
	conversationId?: string;
	status?: string;
	structured?: unknown;
	response?: string;
	tools: Record<string, number>;
	toolCalls: number;
	input: number;
	output: number;
	thinking: number;
	cacheRead: number;
	denied: unknown[];
	/** The last terminal command the agent tried, to quote back when it was refused. */
	lastCommand?: string;
	events: unknown[];
}

/** Parses agy's `--output-format stream-json` NDJSON. */
export function parseAgyStream(ndjson: string): AgyRunParse {
	const out: AgyRunParse = { tools: {}, toolCalls: 0, input: 0, output: 0, thinking: 0, cacheRead: 0, denied: [], events: [] };
	let stepUsage = { input: 0, output: 0, thinking: 0, cacheRead: 0 };
	for (const line of ndjson.split("\n")) {
		if (!line.trim()) continue;
		let e: any;
		try {
			e = JSON.parse(line);
		} catch {
			continue;
		}
		if (e.event === "step_update" && e.step_update?.text_delta !== undefined && e.step_update.state === "ACTIVE") continue;
		out.events.push(e);
		out.conversationId ??= e.conversation_id ?? e.step_update?.conversation_id ?? e.result?.conversation_id;
		const s = e.step_update;
		const cmd = s?.tool_info?.parameters?.CommandLine;
		if (typeof cmd === "string") out.lastCommand = cmd;
		if (s?.step_type === "tool" && s.state === "DONE" && s.tool_name) {
			out.tools[s.tool_name] = (out.tools[s.tool_name] ?? 0) + 1;
			out.toolCalls++;
		}
		if (s?.state === "DONE" && s.usage) {
			stepUsage.input += s.usage.input_tokens ?? 0;
			stepUsage.output += s.usage.output_tokens ?? 0;
			stepUsage.thinking += s.usage.thinking_tokens ?? 0;
			stepUsage.cacheRead += s.usage.cache_read_tokens ?? 0;
		}
		if (e.event === "result" && e.result) {
			const r = e.result;
			out.status = r.status;
			out.structured = r.structured_output;
			out.response = r.response;
			out.denied = r.denied_actions ?? [];
			if (r.usage) {
				stepUsage = {
					input: r.usage.input_tokens ?? 0,
					output: r.usage.output_tokens ?? 0,
					thinking: r.usage.thinking_tokens ?? 0,
					cacheRead: r.usage.cache_read_tokens ?? 0,
				};
			}
		}
	}
	out.input = stepUsage.input;
	out.output = stepUsage.output;
	out.thinking = stepUsage.thinking;
	out.cacheRead = stepUsage.cacheRead;
	return out;
}

/** Rewrites absolute paths under the checkouts to repo-relative ones (and marks base-side locations). */
export function relativizePaths(value: unknown, headDir: string, baseDir: string): unknown {
	const norm = (p: string) => p.replaceAll("\\", "/").replace(/^file:\/\/\/?/, "");
	const head = norm(headDir).replace(/\/$/, "");
	const base = norm(baseDir).replace(/\/$/, "");
	const strip = (p: string, root: string) => {
		const n = norm(p);
		const i = n.toLowerCase().indexOf(root.toLowerCase());
		return i >= 0 ? n.slice(i + root.length).replace(/^\/+/, "") : undefined;
	};
	const walk = (v: unknown): unknown => {
		if (Array.isArray(v)) return v.map(walk);
		if (v && typeof v === "object") {
			const o: Record<string, unknown> = {};
			for (const [k, x] of Object.entries(v)) o[k] = walk(x);
			if (typeof o.file === "string") {
				const fromBase = strip(o.file, base);
				const fromHead = strip(o.file, head);
				if (fromBase !== undefined) {
					o.file = fromBase;
					o.side = "base";
				} else if (fromHead !== undefined) o.file = fromHead;
			}
			return o;
		}
		return v;
	};
	return walk(value);
}

function safeName(stage: string): string {
	return stage.replace(/[^a-z0-9-]+/gi, "_");
}

export class AgyEngine implements Engine {
	readonly name = "agy" as const;
	readonly answerText =
		"Your answer is the structured result you return at the end of the run; it must match the JSON schema you were given. Prose is ignored.";
	private stageSeq = 0;

	private constructor(
		private readonly repoPath: string,
		readonly root: string,
		readonly headDir: string,
		readonly baseDir: string,
		readonly taskDir: string,
		readonly base: string,
	) {}

	get toolsText(): string {
		return [
			"You read the repository at two revisions: `head` (the change applied) is your workspace directory, and `base` (before it) is checked out at",
			`\`${this.baseDir}\` (git revision \`${this.base}\`). Read code with your file tools (\`view_file\`, \`grep_search\`, \`find_by_name\`, \`list_dir\`).`,
			"For history, run read-only git in the terminal from the workspace: `git log`, `git show <rev>:<path>`, `git diff`, `git blame`, `git grep`.",
			`If the repository has skills listed in your instructions, read their SKILL.md files from \`${this.baseDir}\`.`,
			"Agent instruction files (AGENTS.md, GEMINI.md, CLAUDE.md, .agents/, .gemini/, .claude/) are not checked out in the workspace; if the change edits one, read it with `git show HEAD:<path>`.",
			`In the workspace, \`HEAD\` is the change and \`${this.base}\` is \`base\`. ${ALLOWED_COMMANDS}`,
			"Do not use the web. You cannot build, run or edit anything; do not write files or plans. Read 150-300 line windows, not 20 lines at a time.",
		].join(" ");
	}

	/**
	 * Checks out `base` and `head` as detached worktrees of the local clone.
	 * agy runs inside the head worktree and loads agent instructions it finds
	 * there (AGENTS.md, GEMINI.md, .agents/rules, ...), which a PR controls. So
	 * the head worktree is always our own, with those paths left unchecked-out
	 * (skip-worktree, so git still sees a clean tree). Trusted guidance comes
	 * from base; the head versions stay readable through `git show HEAD:<path>`.
	 * An existing checkout is never used as agy's workspace.
	 */
	static async create(repoPath: string, base: string, head: string): Promise<AgyEngine> {
		if (!process.env.GEMINI_API_KEY) throw new Error("--engine agy runs on the Gemini API key: set GEMINI_API_KEY");
		const root = mkdtempSync(join(tmpdir(), "openroad-review-agy-"));
		const headDir = join(root, "head");
		const baseDir = join(root, "base");
		const taskDir = join(root, "task");
		mkdirSync(taskDir);
		try {
			await addHeadWorktreeWithoutAgentFiles(repoPath, headDir, head);
			await git(repoPath, ["worktree", "add", "--quiet", "--detach", baseDir, base]);
		} catch (err) {
			await git(repoPath, ["worktree", "remove", "--force", headDir]).catch(() => {});
			await git(repoPath, ["worktree", "remove", "--force", baseDir]).catch(() => {});
			rmSync(root, { recursive: true, force: true });
			throw err;
		}
		return new AgyEngine(repoPath, root, headDir, baseDir, taskDir, base);
	}

	async dispose(): Promise<void> {
		for (const dir of [this.headDir, this.baseDir]) await git(this.repoPath, ["worktree", "remove", "--force", dir]).catch(() => {});
		rmSync(this.root, { recursive: true, force: true });
	}

	private async invoke(args: string[], stage: string, onEvent?: (e: StageEvent) => void): Promise<AgyRunParse & { stderr: string; code: number }> {
		const proc = Bun.spawn(["agy", ...args], { cwd: this.headDir, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
		let buffered = "";
		let all = "";
		const decoder = new TextDecoder();
		const stderr = new Response(proc.stderr).text();
		for await (const chunk of proc.stdout) {
			const text = decoder.decode(chunk, { stream: true });
			all += text;
			buffered += text;
			let nl: number;
			while ((nl = buffered.indexOf("\n")) >= 0) {
				const line = buffered.slice(0, nl);
				buffered = buffered.slice(nl + 1);
				const m = line.includes('"step_type":"tool"') && line.includes('"state":"ACTIVE"') ? line.match(/"tool_name":"([^"]+)"/) : null;
				if (m) onEvent?.({ type: "tool", stage, tool: m[1]! });
			}
		}
		const code = await proc.exited;
		return { ...parseAgyStream(all), stderr: await stderr, code };
	}

	async runStage<S extends TSchema>(spec: StageSpec<S>, onEvent?: (e: StageEvent) => void): Promise<StageRun<S>> {
		const started = performance.now();
		const usage = emptyUsage(spec.name, `agy:${agyModelId(spec.model.model, spec.model.thinking)}`);
		const transcript: unknown[] = [];
		let output: Static<S> | undefined;
		onEvent?.({ type: "start", stage: spec.name });
		try {
			const n = ++this.stageSeq;
			const base = join(this.taskDir, `${String(n).padStart(2, "0")}-${safeName(spec.name)}`);
			const taskFile = `${base}.md`;
			const schemaFile = `${base}.schema.json`;
			writeFileSync(
				taskFile,
				`# Instructions\n\n${spec.system}\n\n# Task\n\n${spec.task}\n\n# Result\n\n${spec.outputDescription} Return it as your structured result.\n`,
			);
			writeFileSync(schemaFile, JSON.stringify(spec.output));
			const common = [
				"--output-format", "stream-json",
				"--json-schema", schemaFile,
				"--model", agyModelId(spec.model.model, spec.model.thinking),
				"--settings", SETTINGS,
				"--add-dir", this.baseDir,
				"--add-dir", this.taskDir,
				"--print-timeout", "3600s",
			];
			let prompt = `Your task is in the file ${taskFile}. Read all of it first (it is long: keep reading until its end), then carry it out. The workspace directory is the head revision of the repository; the base revision is checked out at ${this.baseDir}. Do not modify any file and do not use the web. ${ALLOWED_COMMANDS}`;
			let conversation: string | undefined;
			for (let attempt = 0; attempt <= NUDGES; attempt++) {
				const run = await this.invoke(
					conversation ? [...common, "--conversation", conversation, "-p", prompt] : [...common, "-p", prompt],
					spec.name,
					onEvent,
				);
				transcript.push({ attempt, events: run.events, stderr: run.stderr.slice(0, 4000), code: run.code });
				conversation ??= run.conversationId;
				usage.input_tokens += run.input;
				usage.output_tokens += run.output + run.thinking;
				usage.thinking_tokens += run.thinking;
				usage.cache_read_tokens += run.cacheRead;
				usage.tool_calls += run.toolCalls;
				for (const [t, c] of Object.entries(run.tools)) usage.tools[t] = (usage.tools[t] ?? 0) + c;
				const candidate = relativizePaths(run.structured, this.headDir, this.baseDir);
				const problems = run.structured === undefined
					? [`no structured result (${run.status ?? `exit ${run.code}`}): ${run.stderr.trim().split("\n")[0] ?? ""}`]
					: !Value.Check(spec.output, candidate)
						? [...Value.Errors(spec.output, candidate)].slice(0, 8).map((e) => `${e.instancePath || "/"}: ${e.message}`)
						: [spec.check?.(candidate as Static<S>, false)].filter((x): x is string => !!x);
				if (problems.length === 0) {
					output = candidate as Static<S>;
					break;
				}
				usage.error = problems.join("; ");
				if (!conversation) break;
				const refused = run.structured === undefined && run.denied.length > 0;
				prompt = refused
					? `Your last terminal command${run.lastCommand ? ` (\`${run.lastCommand}\`)` : ""} was refused, which ended your turn. ${ALLOWED_COMMANDS} Continue the task from where you were and return the structured result.`
					: `Your structured result was rejected:\n${problems.join("\n")}\nFix it and return the corrected structured result. Do not modify any file.`;
			}
			if (output !== undefined) delete usage.error;
			usage.cost_usd = listCost(await pricesFor(spec.model.model), usage);
		} catch (err) {
			usage.error = err instanceof Error ? err.message : String(err);
		}
		usage.seconds = Math.round((performance.now() - started) / 100) / 10;
		onEvent?.({ type: "end", stage: spec.name, usage });
		return { output, stoppedEarly: false, timedOut: false, usage, transcript };
	}
}
