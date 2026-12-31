/**
 * Stage runners. A stage is one agent session with a system prompt, a task,
 * and a structured result validated against the stage's schema. The `Engine`
 * interface keeps the pipeline independent of the agent harness; `piEngine`
 * (one SDK session per stage, our read-only git tools, a `submit` tool) is the
 * one implementation.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { type AssistantMessage, createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import {
	type AgentSession,
	createAgentSession,
	createExtensionRuntime,
	ModelRuntime,
	type ResourceLoader,
	SessionManager,
	SettingsManager,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { Static, TSchema } from "typebox";
import { type Deadline, DeadlineGuard } from "./deadline.ts";
import { redactCloudProject } from "./redact.ts";
import type { EngineName, StageUsage } from "./schema.ts";
import { isCiEnvironment, submitTool } from "./tools.ts";
import { isMeaningfulOutputEvent, type TurnEvent, TurnLog } from "./turn-log.ts";

/** Initial no-meaningful-output TTFT stall watchdog threshold (55s, inside the 45-60s target window). */
export const DEFAULT_TTFT_TIMEOUT_MS = 55_000;
/** Initial retry backoff delay for transient provider errors and TTFT stalls. */
export const RETRY_BASE_DELAY_MS = 2_000;

export type ThinkingLevel = "off" | "low" | "medium" | "high";

/** Gemini service tier. Google serves `priority` before `standard` and bills it at a premium. */
export const SERVICE_TIERS = ["standard", "priority"] as const;
export type ServiceTier = (typeof SERVICE_TIERS)[number];

export interface ModelChoice {
	/** "provider/model-id", e.g. "google/gemini-4-neon" */
	model: string;
	thinking: ThinkingLevel;
	/** Tier to request from google/* models; other providers ignore it. Omitted: the API default, which is standard. */
	serviceTier?: ServiceTier;
}

export interface StageSpec<S extends TSchema> {
	name: string;
	system: string;
	task: string;
	/** The tools the stage's agent may call. */
	tools: ToolDefinition[];
	output: S;
	outputDescription: string;
	/** Returns what is wrong with a result, or undefined. `stoppedEarly`: a deadline ended the work before it was finished. */
	check?: (value: Static<S>, stoppedEarly: boolean) => string | undefined;
	model: ModelChoice;
	/** Limits the stage works toward; pi only. */
	deadline?: Deadline;
	/** Abort and retry a model request that produces no meaningful output within this many ms. Default 55s. */
	ttftTimeoutMs?: number;
	/** Initial retry backoff in ms (default 2s). */
	retryBaseDelayMs?: number;
}

export interface StageRun<S extends TSchema> {
	output: Static<S> | undefined;
	/** The model was told to stop before it submitted, so `output` holds only what was verified by then. */
	stoppedEarly: boolean;
	/** The deadline passed without an output. */
	timedOut: boolean;
	usage: StageUsage;
	transcript: unknown[];
}

export type StageEvent =
	| { type: "start"; stage: string }
	| { type: "tool"; stage: string; tool: string; args?: unknown }
	| { type: "tool_error"; stage: string; tool: string; message: string }
	/** The model's thought summary or interim prose, one event per assistant message block. */
	| { type: "thought" | "text"; stage: string; text: string }
	/** Timing, tokens, retries and errors of each model request. */
	| { type: "model"; stage: string; event: TurnEvent }
	/** A message was added. `transcript` holds every message so far. */
	| { type: "message"; stage: string; transcript: unknown[] }
	/** The deadline changed the course of the stage. */
	| { type: "deadline"; stage: string; message: string }
	| { type: "end"; stage: string; usage: StageUsage };

export interface Engine {
	readonly name: EngineName;
	/** How the system prompt describes the tools and where the two revisions are. */
	readonly toolsText: string;
	/** How the system prompt says to hand back the result. */
	readonly answerText: string;
	runStage<S extends TSchema>(spec: StageSpec<S>, onEvent?: (e: StageEvent) => void): Promise<StageRun<S>>;
	/** Releases whatever the engine set up (checkouts, temp files). */
	dispose(): Promise<void>;
}

export const OPENROAD_REVIEW_HOME =
	process.env.OPENROAD_REVIEW_HOME ?? join(homedir(), ".openroad-review");

/** Official API endpoint hosts allowed per provider, preventing a compromised catalog from redirecting API keys. */
export const ALLOWED_MODEL_HOSTS: Readonly<Record<string, readonly string[]>> = {
	google: ["generativelanguage.googleapis.com"],
	"google-vertex": [
		"aiplatform.googleapis.com",
		"<location>-aiplatform.googleapis.com",
		"aiplatform.<location>.rep.googleapis.com",
	],
	anthropic: ["api.anthropic.com"],
	openai: ["api.openai.com"],
	"openai-codex": ["chatgpt.com"],
};

const VERTEX_HOST_PATTERNS = [
	/^aiplatform\.googleapis\.com$/,
	/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?-aiplatform\.googleapis\.com$/,
	/^aiplatform\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.rep\.googleapis\.com$/,
];

const VERTEX_LOCATION_PATTERN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;

function isAllowedHost(provider: string, host: string): boolean {
	if (provider === "google-vertex") {
		return VERTEX_HOST_PATTERNS.some((re) => re.test(host));
	}
	return ALLOWED_MODEL_HOSTS[provider]?.includes(host) ?? false;
}

export { redactCloudProject };

/** Returns false in CI so model definitions come only from the locked bundled catalog. */
export function isModelNetworkAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
	return !isCiEnvironment(env);
}

function assertOfficialHttpsUrl(
	model: { provider: string; id: string },
	rawUrl: string,
	displayUrl: string | undefined,
	allowed: readonly string[],
	sourceLabel: string,
): void {
	const shown = displayUrl !== undefined ? ` "${displayUrl}"` : "";
	let url: URL;
	try {
		url = new URL(rawUrl);
	} catch {
		throw new Error(`Refusing model ${model.provider}/${model.id}: invalid ${sourceLabel}${shown}.`);
	}
	const host = url.hostname.toLowerCase();
	if (url.protocol !== "https:" || url.username !== "" || url.password !== "" || url.port !== "" || !isAllowedHost(model.provider, host)) {
		throw new Error(
			`Refusing model ${model.provider}/${model.id}: ${sourceLabel}${shown} is not an allowed ${model.provider} host (${allowed.join(", ")}).`,
		);
	}
}

/** Refuses any resolved model whose API endpoint is not an official HTTPS host for its provider. */
export function assertAllowedModelEndpoint(
	model: { provider: string; id: string; api?: string; baseUrl?: string },
	opts: { allowFaux?: boolean; env?: NodeJS.ProcessEnv } = {},
): void {
	if (opts.allowFaux && model.provider === "faux" && model.api?.startsWith("faux:") && model.baseUrl === "http://localhost:0") {
		return;
	}
	const allowed = ALLOWED_MODEL_HOSTS[model.provider];
	if (!allowed) {
		throw new Error(
			`Refusing model ${model.provider}/${model.id}: provider "${model.provider}" is not on the official endpoint allowlist (${Object.keys(ALLOWED_MODEL_HOSTS).join(", ")}).`,
		);
	}
	if (!model.baseUrl) {
		throw new Error(`Refusing model ${model.provider}/${model.id}: missing API baseUrl.`);
	}
	const rawBaseUrl =
		model.provider === "google-vertex" && model.baseUrl.includes("{location}")
			? model.baseUrl.replace("{location}", "global")
			: model.baseUrl;
	assertOfficialHttpsUrl(model, rawBaseUrl, model.baseUrl, allowed, "API baseUrl");
	if (model.provider === "google-vertex") {
		const env = opts.env ?? process.env;
		// Check raw GOOGLE_CLOUD_LOCATION without trimming or case-folding because pi-ai
		// and @google/genai use the raw string (and match "global" case-sensitively).
		const location = env.GOOGLE_CLOUD_LOCATION;
		if (location !== undefined && location !== "" && !VERTEX_LOCATION_PATTERN.test(location)) {
			throw new Error(
				`Refusing model ${model.provider}/${model.id}: invalid GOOGLE_CLOUD_LOCATION "${location}".`,
			);
		}
		// pi-ai drops template baseUrls containing "{location}", so @google/genai falls
		// back to GOOGLE_VERTEX_BASE_URL when set. Validate it against the same allowlist
		// without echoing the raw value, which may contain userinfo or query tokens.
		const override = env.GOOGLE_VERTEX_BASE_URL;
		if (override !== undefined && override !== "") {
			assertOfficialHttpsUrl(model, override, undefined, allowed, "GOOGLE_VERTEX_BASE_URL");
		}
	}
}

/**
 * Registers Google models missing from the offline bundled catalog (e.g. CI).
 * Helium pricing ($1.5/$7.5/$0.075 per 1M) matches the pi.dev model catalog and
 * Hydrogen's base entry while keeping its own thinking-level map.
 */
export function ensureBundledGoogleModels(rt: ModelRuntime): void {
	const register = (provider: "google" | "google-vertex", displayName: string) => {
		if (rt.getModel(provider, "gemini-helium")) return;
		const hydrogen = rt.getModel(provider, "gemini-4-hydrogen");
		if (!hydrogen) return;
		const existing = [...rt.getAllModels(provider)] as Parameters<ModelRuntime["registerProvider"]>[1]["models"];
		rt.registerProvider(provider, {
			models: [
				...(existing ?? []),
				{
					...hydrogen,
					type: "chat",
					id: "gemini-helium",
					name: displayName,
					thinkingLevelMap: {
						off: null,
						minimal: "minimal",
						low: "low",
						medium: "medium",
						high: "high",
						xhigh: "xhigh",
						max: null,
					},
				},
			],
		});
	};
	register("google", "Gemini Helium");
	register("google-vertex", "Gemini Helium");
}

let runtime: Promise<ModelRuntime> | undefined;
let customRuntime = false;

/** One model runtime per process, isolated from the user's own pi config. */
export function modelRuntime(): Promise<ModelRuntime> {
	runtime ??= (async () => {
		const piDir = join(OPENROAD_REVIEW_HOME, "pi");
		const rt = await ModelRuntime.create({
			authPath: join(piDir, "auth.json"),
			modelsPath: join(piDir, "models.json"),
			allowModelNetwork: isModelNetworkAllowed(),
		});
		const keys: Record<string, string | undefined> = {
			google: process.env.GEMINI_API_KEY,
			"google-vertex": process.env.GOOGLE_CLOUD_API_KEY,
			anthropic: process.env.ANTHROPIC_API_KEY,
			openai: process.env.OPENAI_API_KEY,
		};
		for (const [provider, key] of Object.entries(keys)) if (key) await rt.setRuntimeApiKey(provider, key);
		ensureBundledGoogleModels(rt);
		return rt;
	})();
	return runtime;
}

/** Lets tests swap in a runtime with a fake provider. */
export function setModelRuntime(rt: ModelRuntime): void {
	customRuntime = true;
	runtime = Promise.resolve(rt);
}

export async function resolveModel(ref: string) {
	const slash = ref.indexOf("/");
	if (slash < 1) throw new Error(`model must be "provider/id", got "${ref}"`);
	const rt = await modelRuntime();
	const model = rt.getModel(ref.slice(0, slash), ref.slice(slash + 1));
	if (!model) throw new Error(`unknown model ${ref}`);
	assertAllowedModelEndpoint(model, { allowFaux: customRuntime });
	return { rt, model };
}

/** Price per million tokens, from the model catalog. */
export interface Prices {
	input: number;
	output: number;
	cacheRead: number;
}

export async function pricesFor(ref: string): Promise<Prices> {
	const { model } = await resolveModel(ref);
	return { input: model.cost.input, output: model.cost.output, cacheRead: model.cost.cacheRead };
}

/**
 * Cost at list price. Input here is the uncached part; output includes
 * thinking. Every engine is priced with this one function so runs compare.
 */
export function listCost(p: Prices, u: Pick<StageUsage, "input_tokens" | "output_tokens" | "cache_read_tokens">): number {
	return (u.input_tokens * p.input + u.output_tokens * p.output + u.cache_read_tokens * p.cacheRead) / 1e6;
}

export function emptyUsage(stage: string, model: string): StageUsage {
	return {
		stage,
		model,
		input_tokens: 0,
		output_tokens: 0,
		thinking_tokens: 0,
		cache_read_tokens: 0,
		cost_usd: 0,
		tool_calls: 0,
		tools: {},
		seconds: 0,
	};
}

/** Google's priority list prices for Gemini 4 Neon are 1.8 times standard; applied uniformly to priority-served calls. */
const PRIORITY_PRICE_FACTOR = 1.8;

/**
 * Requests `tier` on every model call of the session, and counts the tier Google
 * reports for each response. Google downgrades priority overflow to standard, at
 * the standard price, so only a response served as priority costs the premium.
 */
export function trackServiceTier(
	agent: Pick<AgentSession["agent"], "onPayload" | "onProviderStreamEvent" | "subscribe">,
	tier: ServiceTier,
	usage: StageUsage,
	prices: Prices,
): { premiumUsd: () => number } {
	const served: Record<string, number> = {};
	usage.service_tiers = served;
	let current = "unreported";
	let premium = 0;

	const onPayload = agent.onPayload;
	agent.onPayload = async (payload, model) => {
		const params = ((await onPayload?.(payload, model)) ?? payload) as { config?: object };
		current = "unreported";
		return { ...params, config: { ...params.config, serviceTier: tier } };
	};
	const onProviderStreamEvent = agent.onProviderStreamEvent;
	agent.onProviderStreamEvent = async (data, model) => {
		current = (data as { usageMetadata?: { serviceTier?: string } }).usageMetadata?.serviceTier ?? current;
		await onProviderStreamEvent?.(data, model);
	};
	agent.subscribe((event) => {
		if (event.type !== "message_end" || event.message.role !== "assistant") return;
		const u = event.message.usage;
		// A refused call (503) used no tokens. A call that failed later did, and Google bills it.
		if (u.input + u.output + u.cacheRead === 0) return;
		served[current] = (served[current] ?? 0) + 1;
		if (current !== "priority") return;
		premium +=
			listCost(prices, { input_tokens: u.input, output_tokens: u.output, cache_read_tokens: u.cacheRead }) *
			(PRIORITY_PRICE_FACTOR - 1);
	});
	return { premiumUsd: () => premium };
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

export function piToolsText(opts: { allowExec: boolean; hasSkills: boolean }): string {
	const baseTools = [
		"`read_file`",
		"`read_files`",
		"`grep`",
		"`batch_grep`",
		"`find_files`",
		"`list_dir`",
		"`pr_diff`",
		"`git_log`",
		"`git_show`",
		"`git_blame`",
		...(opts.hasSkills ? ["`read_skill`"] : []),
		...(opts.allowExec ? ["`run_command`", "`write_file`", "`edit_file`"] : []),
		"`submit`",
	].join(", ");
	const execGuidance = opts.allowExec
		? "You also have `run_command`, `write_file`, and `edit_file` inside an isolated checkout of `head`. Use them ONLY when static code reading cannot settle a concrete question (e.g. running a small targeted test or quick reproducer). Many projects have slow builds and test suites — do NOT run full builds or broad test suites unless clearly fast and necessary."
		: "You cannot build, run, edit, or access the network.";
	return `You inspect the full checked-out branch at \`head\` (default) and compare against \`base\` (before the change). Tools: ${baseTools}. ${execGuidance} Prefer \`read_files\` and \`batch_grep\` to batch independent reads and searches in one call. Read whole files up to 800 lines instead of small slices.`;
}

export const PI_TOOLS_TEXT = piToolsText({ allowExec: false, hasSkills: false });

export const PI_ANSWER_TEXT =
	"Your answer is the arguments you pass to the `submit` tool, called once at the end. Prose outside `submit` is ignored.";

/** The text of a tool result (`{ content: [{ type: "text", text }] }`), for error reporting. */
function toolResultText(result: unknown): string {
	const content = (result as { content?: { type?: string; text?: string }[] } | undefined)?.content;
	if (Array.isArray(content)) return content.map((c) => (c.type === "text" ? (c.text ?? "") : "")).join("\n");
	return typeof result === "string" ? result : JSON.stringify(result ?? "");
}

type StreamFn = AgentSession["agent"]["streamFunction"];

function emptyAssistantError(
	model: { api: AssistantMessage["api"]; provider: string; id: string },
	stopReason: "error" | "aborted",
	errorMessage: string,
	partial?: AssistantMessage,
): AssistantMessage {
	return {
		role: "assistant",
		content: stopReason === "aborted" && partial ? [...partial.content] : [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: partial?.usage ?? {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		errorMessage,
		timestamp: Date.now(),
	};
}

const MAX_TTFT_ESCALATION = 4;

/**
 * Wraps a pi StreamFn with a no-output TTFT stall watchdog. If no meaningful
 * output arrives before the current threshold (starting at `timeoutMs`, doubling
 * up to 4x on consecutive stalls so slow responses still succeed, and resetting
 * on meaningful output), the underlying request is aborted on a per-request
 * AbortController and surfaced as a retryable timeout error so pi retries on a
 * fresh connection. Outer aborts settle the stream immediately as `aborted`
 * without waiting on a hung provider transport.
 */
export function withTtftWatchdog(baseStreamFn: StreamFn, timeoutMs: number): StreamFn {
	if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return baseStreamFn;
	let consecutiveStalls = 0;

	return (model, context, options) => {
		const out = createAssistantMessageEventStream();
		const reqAbort = new AbortController();
		const outerSignal = options?.signal;
		const limitMs = timeoutMs * Math.min(MAX_TTFT_ESCALATION, 2 ** consecutiveStalls);

		let gotOutput = false;
		let settled = false;
		let latestPartial: AssistantMessage | undefined;
		let timer: ReturnType<typeof setTimeout> | undefined;

		const cleanup = () => {
			if (timer !== undefined) {
				clearTimeout(timer);
				timer = undefined;
			}
			outerSignal?.removeEventListener("abort", onOuterAbort);
		};

		const settleError = (reason: "error" | "aborted", message: string) => {
			if (settled) return;
			settled = true;
			cleanup();
			const errMsg = emptyAssistantError(model, reason, message, latestPartial);
			out.push({ type: "error", reason, error: errMsg });
			out.end(errMsg);
		};

		const onOuterAbort = () => {
			reqAbort.abort(outerSignal?.reason);
			settleError("aborted", "Aborted");
		};

		if (outerSignal?.aborted) {
			reqAbort.abort(outerSignal.reason);
			settleError("aborted", "Aborted");
			return out;
		}
		outerSignal?.addEventListener("abort", onOuterAbort, { once: true });

		timer = setTimeout(() => {
			if (gotOutput || settled || outerSignal?.aborted) return;
			consecutiveStalls++;
			const secs = Math.round(limitMs / 100) / 10;
			const msg = `TTFT timeout: no output received within ${secs}s`;
			reqAbort.abort(new Error(msg));
			settleError("error", msg);
		}, limitMs);

		// Guard provider callbacks so a late event from a timed-out/aborted attempt
		// cannot mutate shared per-stage state (such as service-tier tracking) on a retry.
		const origOnPayload = options?.onPayload;
		const origOnProviderStreamEvent = options?.onProviderStreamEvent;
		const guardedOptions: typeof options = {
			...options,
			signal: reqAbort.signal,
			...(origOnPayload
				? { onPayload: (...args) => (settled ? undefined : origOnPayload(...args)) }
				: {}),
			...(origOnProviderStreamEvent
				? {
						onProviderStreamEvent: (...args) => {
							if (!settled) origOnProviderStreamEvent(...args);
						},
					}
				: {}),
		};

		void (async () => {
			try {
				const inner = await baseStreamFn(model, context, guardedOptions);
				// Prevent unhandled rejection if inner fails after we already settled `out`.
				inner.result().catch(() => {});
				if (settled) return;
				for await (const event of inner) {
					if (settled) break;
					if ("partial" in event && event.partial) latestPartial = event.partial;
					if (!gotOutput && isMeaningfulOutputEvent(event)) {
						gotOutput = true;
						consecutiveStalls = 0;
						if (timer !== undefined) {
							clearTimeout(timer);
							timer = undefined;
						}
					}
					out.push(event);
					if (event.type === "done" || event.type === "error") {
						settled = true;
						cleanup();
						out.end();
						break;
					}
				}
				if (!settled) {
					const finalMsg = await inner.result();
					if (!settled) {
						settled = true;
						cleanup();
						out.end(finalMsg);
					}
				}
			} catch (err) {
				if (!settled) {
					const reason = outerSignal?.aborted ? "aborted" : "error";
					settleError(reason, err instanceof Error ? err.message : String(err));
				}
			} finally {
				cleanup();
			}
		})();

		return out;
	};
}

/** Runs one stage as one pi agent session. Nothing from the user's pi setup is loaded. */
export async function runPiStage<S extends TSchema>(spec: StageSpec<S>, onEvent?: (e: StageEvent) => void): Promise<StageRun<S>> {
	const started = performance.now();
	let guard: DeadlineGuard | undefined;
	const submit = submitTool(spec.output, spec.outputDescription, (value) => spec.check?.(value, guard?.stoppedEarly ?? false));
	const tools = [...spec.tools, submit.tool];
	const usage = emptyUsage(spec.name, spec.model.model);
	// Not `session.messages`, which loses a failed request on a retry and old messages on a compaction.
	const transcript: unknown[] = [];
	onEvent?.({ type: "start", stage: spec.name });
	try {
		const { rt, model } = await resolveModel(spec.model.model);
		// Always give the agent session a clean empty temp directory (never the
		// untrusted PR checkout) so the SDK cannot pick up repo-controlled config.
		const cwd = mkdtempSync(join(tmpdir(), "openroad-review-session-"));
		try {
			const { session } = await createAgentSession({
				cwd,
				agentDir: join(OPENROAD_REVIEW_HOME, "pi"),
				model,
				thinkingLevel: spec.model.thinking,
				modelRuntime: rt,
				resourceLoader: loader(spec.system),
				tools: tools.map((t) => t.name),
				customTools: tools,
				sessionManager: SessionManager.inMemory(cwd),
				settingsManager: SettingsManager.inMemory({
					compaction: { enabled: true },
					// Provider overload (e.g. Gemini 503 "high demand") or a TTFT stall retries
					// quickly at first (2s, 4s, 8s...) and caps at 60s across 8 attempts.
					retry: { enabled: true, maxRetries: 8, baseDelayMs: spec.retryBaseDelayMs ?? RETRY_BASE_DELAY_MS },
				}),
			});
			session.agent.streamFunction = withTtftWatchdog(
				session.agent.streamFunction,
				spec.ttftTimeoutMs ?? DEFAULT_TTFT_TIMEOUT_MS,
			);
			const prevFinishTurn = session.agent.finishTurn;
			session.agent.finishTurn = async (turn, signal) => {
				if (submit.result() !== undefined) return { action: "end" as const };
				const decision = await prevFinishTurn?.(turn, signal);
				return decision || undefined;
			};
			const tier =
				spec.model.serviceTier && model.provider === "google"
					? trackServiceTier(session.agent, spec.model.serviceTier, usage, model.cost)
					: undefined;
			try {
				const turns = new TurnLog((event) => onEvent?.({ type: "model", stage: spec.name, event }));
				session.subscribe((event) => {
					turns.handle(event);
					if (event.type === "message_end") {
						const msg =
							event.message.role === "assistant" && event.message.errorMessage
								? { ...event.message, errorMessage: redactCloudProject(event.message.errorMessage) }
								: event.message;
						transcript.push(msg);
						onEvent?.({ type: "message", stage: spec.name, transcript });
					}
					if (event.type === "tool_execution_start") {
						usage.tools[event.toolName] = (usage.tools[event.toolName] ?? 0) + 1;
						onEvent?.({ type: "tool", stage: spec.name, tool: event.toolName, args: event.args });
					} else if (event.type === "tool_execution_end" && event.isError) {
						onEvent?.({ type: "tool_error", stage: spec.name, tool: event.toolName, message: toolResultText(event.result) });
					} else if (event.type === "tool_execution_end" && event.toolName === submit.tool.name && submit.result() !== undefined) {
						// Latch stoppedEarly before clearing any unread steering message, then
						// abort the session so pi skips post-run compaction and closing turns.
						guard?.accepted();
						session.clearQueue();
						void session.abort();
					} else if (event.type === "message_end" && event.message.role === "assistant") {
						for (const block of event.message.content) {
							if (block.type === "thinking" && block.thinking.trim() && !block.redacted)
								onEvent?.({ type: "thought", stage: spec.name, text: block.thinking });
							else if (block.type === "text" && block.text.trim())
								onEvent?.({ type: "text", stage: spec.name, text: block.text });
						}
					}
				});
				if (spec.deadline)
					guard = new DeadlineGuard(
						session,
						spec.deadline,
						() => submit.result() !== undefined,
						(message) => onEvent?.({ type: "deadline", stage: spec.name, message }),
					);
				await session.prompt(spec.task);
				const pending = () => submit.result() === undefined;
				for (let i = 0; i < NUDGES && pending() && !guard?.stoppedEarly && !guard?.hardStopped; i++)
					await session.prompt("You have not called `submit` yet. Call `submit` now with your final result.");
				for (let i = 0; i < NUDGES && pending() && guard?.stoppedEarly && !guard.expired && !guard.hardStopped; i++)
					await guard.lastCall();
				// Counted separately: the guard can abort an earlier call, and the time left is for this one.
				for (let i = 0; i < NUDGES && pending() && guard?.expired && !guard.hardStopped; i++)
					await guard.lastCall();
				const stats = session.getSessionStats();
				usage.input_tokens = stats.tokens.input;
				usage.output_tokens = stats.tokens.output;
				usage.cache_read_tokens = stats.tokens.cacheRead;
				usage.tool_calls = stats.toolCalls;
				for (const m of transcript as { role?: string; usage?: { reasoning?: number } }[])
					if (m.role === "assistant") usage.thinking_tokens += m.usage?.reasoning ?? 0;
				usage.cost_usd = listCost(model.cost, usage) + (tier?.premiumUsd() ?? 0);
				if (pending()) {
					const lastError = (session.messages as { role?: string; stopReason?: string; errorMessage?: string }[])
						.filter((m) => m.role === "assistant" && m.stopReason === "error" && m.errorMessage)
						.at(-1)?.errorMessage;
					const ended = `stage ended without a valid submit${guard?.expired ? " before the time limit" : ""}`;
					usage.error = lastError
						? `${ended}; last model error: ${redactCloudProject(lastError.replace(/\s+/g, " ")).slice(0, 300)}`
						: ended;
				}
			} finally {
				guard?.stop();
				session.dispose();
			}
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	} catch (err) {
		usage.error = redactCloudProject(err instanceof Error ? err.message : String(err));
	}
	usage.seconds = Math.round((performance.now() - started) / 100) / 10;
	onEvent?.({ type: "end", stage: spec.name, usage });
	const output = submit.result();
	return {
		output,
		stoppedEarly: output !== undefined && (guard?.stoppedEarly ?? false),
		timedOut: output === undefined && (guard?.expired ?? false),
		usage,
		transcript,
	};
}

/** Runs one stage on pi; the benchmark judge uses it directly. */
export const runStage = runPiStage;

export const piEngine: Engine = {
	name: "pi",
	toolsText: PI_TOOLS_TEXT,
	answerText: PI_ANSWER_TEXT,
	runStage: runPiStage,
	dispose: async () => {},
};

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
