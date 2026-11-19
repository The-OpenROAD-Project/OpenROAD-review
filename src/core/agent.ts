/**
 * Runs one stage as one pi agent session: a fixed system prompt, a task, the
 * read-only tools, and a `submit` tool whose schema is the stage's output.
 * Nothing from the user's pi setup (skills, AGENTS.md, extensions) is loaded.
 */
import { homedir } from "node:os";
import { join } from "node:path";
import {
	createAgentSession,
	createExtensionRuntime,
	ModelRuntime,
	type ResourceLoader,
	SessionManager,
	SettingsManager,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { Static, TSchema } from "typebox";
import type { StageUsage } from "./schema.ts";
import { submitTool } from "./tools.ts";

export type ThinkingLevel = "off" | "low" | "medium" | "high";

export interface ModelChoice {
	/** "provider/model-id", e.g. "google/gemini-4-neon" */
	model: string;
	thinking: ThinkingLevel;
}

export interface StageSpec<S extends TSchema> {
	name: string;
	system: string;
	task: string;
	tools: ToolDefinition[];
	output: S;
	outputDescription: string;
	check?: (value: Static<S>) => string | undefined;
	model: ModelChoice;
}

export interface StageRun<S extends TSchema> {
	output: Static<S> | undefined;
	usage: StageUsage;
	transcript: unknown[];
}

export type StageEvent =
	| { type: "start"; stage: string }
	| { type: "tool"; stage: string; tool: string }
	| { type: "end"; stage: string; usage: StageUsage };

export const OR_REVIEW_HOME = process.env.OR_REVIEW_HOME ?? join(homedir(), ".or-review");

let runtime: Promise<ModelRuntime> | undefined;

/** One model runtime per process, isolated from the user's own pi config. */
export function modelRuntime(): Promise<ModelRuntime> {
	runtime ??= (async () => {
		const piDir = join(OR_REVIEW_HOME, "pi");
		// The bundled catalog lags new models (gemini-4-neon is only in the online one), so refresh it.
		const rt = await ModelRuntime.create({
			authPath: join(piDir, "auth.json"),
			modelsPath: join(piDir, "models.json"),
			allowModelNetwork: true,
		});
		const keys: Record<string, string | undefined> = {
			google: process.env.GEMINI_API_KEY,
			anthropic: process.env.ANTHROPIC_API_KEY,
			openai: process.env.OPENAI_API_KEY,
		};
		for (const [provider, key] of Object.entries(keys)) if (key) await rt.setRuntimeApiKey(provider, key);
		return rt;
	})();
	return runtime;
}

/** Lets tests swap in a runtime with a fake provider. */
export function setModelRuntime(rt: ModelRuntime): void {
	runtime = Promise.resolve(rt);
}

export async function resolveModel(ref: string) {
	const slash = ref.indexOf("/");
	if (slash < 1) throw new Error(`model must be "provider/id", got "${ref}"`);
	const rt = await modelRuntime();
	const model = rt.getModel(ref.slice(0, slash), ref.slice(slash + 1));
	if (!model) throw new Error(`unknown model ${ref}`);
	return { rt, model };
}

function loader(system: string): ResourceLoader {
	return {
		getExtensions: () => ({ extensions: [], errors: [], runtime: createExtensionRuntime() }),
		getSkills: () => ({ skills: [], diagnostics: [] }),
		getPrompts: () => ({ prompts: [], diagnostics: [] }),
		getThemes: () => ({ themes: [], diagnostics: [] }),
		getAgentsFiles: () => ({ agentsFiles: [] }),
		getSystemPrompt: () => system,
		getSystemPromptSource: () => undefined,
		getAppendSystemPrompt: () => [],
		getAppendSystemPromptSources: () => [],
		extendResources: () => {},
		reload: async () => {},
	} as unknown as ResourceLoader;
}

const NUDGES = 2;

export async function runStage<S extends TSchema>(spec: StageSpec<S>, onEvent?: (e: StageEvent) => void): Promise<StageRun<S>> {
	const started = performance.now();
	const submit = submitTool(spec.output, spec.outputDescription, spec.check);
	const tools = [...spec.tools, submit.tool];
	const usage: StageUsage = {
		stage: spec.name,
		model: spec.model.model,
		input_tokens: 0,
		output_tokens: 0,
		cache_read_tokens: 0,
		cost_usd: 0,
		tool_calls: 0,
		seconds: 0,
	};
	let transcript: unknown[] = [];
	onEvent?.({ type: "start", stage: spec.name });
	try {
		const { rt, model } = await resolveModel(spec.model.model);
		const cwd = join(OR_REVIEW_HOME, "work");
		const { session } = await createAgentSession({
			cwd,
			agentDir: join(OR_REVIEW_HOME, "pi"),
			model,
			thinkingLevel: spec.model.thinking,
			modelRuntime: rt,
			resourceLoader: loader(spec.system),
			tools: tools.map((t) => t.name),
			customTools: tools,
			sessionManager: SessionManager.inMemory(cwd),
			settingsManager: SettingsManager.inMemory({
				compaction: { enabled: true },
				retry: { enabled: true, maxRetries: 4 },
			}),
		});
		try {
			session.subscribe((event) => {
				if (event.type === "tool_execution_start") onEvent?.({ type: "tool", stage: spec.name, tool: event.toolName });
			});
			await session.prompt(spec.task);
			for (let i = 0; i < NUDGES && submit.result() === undefined; i++)
				await session.prompt("You have not called `submit` yet. Call `submit` now with your final result.");
			const stats = session.getSessionStats();
			usage.input_tokens = stats.tokens.input;
			usage.output_tokens = stats.tokens.output;
			usage.cache_read_tokens = stats.tokens.cacheRead;
			usage.cost_usd = stats.cost;
			usage.tool_calls = stats.toolCalls;
			transcript = session.messages as unknown[];
			if (submit.result() === undefined) usage.error = "stage ended without a valid submit";
		} finally {
			session.dispose();
		}
	} catch (err) {
		usage.error = err instanceof Error ? err.message : String(err);
	}
	usage.seconds = Math.round((performance.now() - started) / 100) / 10;
	onEvent?.({ type: "end", stage: spec.name, usage });
	return { output: submit.result(), usage, transcript };
}

/** Runs async jobs with at most `limit` in flight, keeping input order. */
export async function pool<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
	const results = new Array<R>(items.length);
	let next = 0;
	const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
		while (next < items.length) {
			const i = next++;
			results[i] = await fn(items[i]!, i);
		}
	});
	await Promise.all(workers);
	return results;
}
