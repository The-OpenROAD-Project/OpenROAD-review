import { beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type AssistantMessage,
	createAssistantMessageEventStream,
	fauxAssistantMessage,
	type FauxProviderHandle,
	fauxProvider,
	fauxText,
	fauxToolCall,
} from "@earendil-works/pi-ai";
import { defineTool, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { runPiStage, type StageEvent, setModelRuntime, withTtftWatchdog } from "../src/core/agent.ts";
import { type TurnEvent, TurnLog } from "../src/core/turn-log.ts";

let faux: FauxProviderHandle;

beforeAll(async () => {
	const piDir = mkdtempSync(join(tmpdir(), "openroad-review-watchdog-"));
	const rt = await ModelRuntime.create({ authPath: join(piDir, "auth.json"), modelsPath: null, refreshOnCreate: false });
	faux = fauxProvider({
		provider: "faux",
		models: [
			{ id: "scripted", reasoning: true },
			{ id: "small", contextWindow: 40_000 },
		],
	});
	rt.registerNativeProvider(faux.provider);
	await rt.setRuntimeApiKey("faux", "test");
	setModelRuntime(rt);
});

const Out = Type.Object({ ok: Type.Boolean() });

function dummyModel() {
	return { api: "faux:test" as AssistantMessage["api"], provider: "faux", id: "scripted" };
}

function makePartial(
	usage = {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
	content: AssistantMessage["content"] = [],
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "faux:test" as AssistantMessage["api"],
		provider: "faux",
		model: "scripted",
		usage,
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

describe("post-submit termination and TTFT stall watchdog", () => {
	test("stops immediately after submit even when submit crosses the compaction threshold", async () => {
		let calls = 0;
		faux.setResponses([
			() => {
				calls++;
				return fauxAssistantMessage(fauxToolCall("look", {}), { stopReason: "toolUse" });
			},
			() => {
				calls++;
				// Together with the look result (~12k tokens), this pushes usage above small's
				// 23,616-token compaction threshold (40,000 - 16,384) on the submit turn itself.
				return fauxAssistantMessage(
					[fauxText("done ".repeat(12_000)), fauxToolCall("submit", { ok: true })],
					{ stopReason: "toolUse" },
				);
			},
			() => {
				calls++;
				return fauxAssistantMessage("Should never run post-submit compaction or closing turn.");
			},
		]);

		const events: StageEvent[] = [];
		const run = await runPiStage(
			{
				name: "review",
				system: "sys",
				task: "task",
				tools: [
					defineTool({
						name: "look",
						label: "Look",
						description: "Look.",
						parameters: Type.Object({}),
						execute: async () => ({ content: [{ type: "text", text: "int x; ".repeat(7000) }], details: {} }),
					}),
				],
				output: Out,
				outputDescription: "Submit.",
				model: { model: "faux/small", thinking: "off" },
			},
			(e) => events.push(e),
		);

		expect(run.output).toEqual({ ok: true });
		expect(run.usage.error).toBeUndefined();
		expect(calls).toBe(2);
		const submitMsg = run.transcript
			.filter((m): m is AssistantMessage => (m as AssistantMessage)?.role === "assistant")
			.at(-1);
		expect(submitMsg?.usage.totalTokens).toBeGreaterThan(23_616);
		expect(events.some((e) => e.type === "model" && e.event.type === "compaction_start")).toBe(false);
	});

	test("aborts a stalled request at ttftTimeoutMs, escalates across provider errors up to 4x, and resets after output", async () => {
		let calls = 0;
		let firstAborted = false;
		faux.setResponses([
			async (_ctx: unknown, options?: { signal?: AbortSignal }) => {
				calls++;
				await new Promise<void>((resolve) => {
					options?.signal?.addEventListener("abort", () => {
						firstAborted = true;
						resolve();
					});
				});
				return fauxAssistantMessage("never delivered");
			},
			async () => {
				calls++;
				// Slower than the initial 120ms limit, comfortably within the escalated 240ms limit.
				await Bun.sleep(150);
				return fauxAssistantMessage(fauxToolCall("submit", { ok: true }), { stopReason: "toolUse" });
			},
		]);

		const events: StageEvent[] = [];
		const run = await runPiStage(
			{
				name: "review",
				system: "sys",
				task: "task",
				tools: [],
				output: Out,
				outputDescription: "Submit.",
				model: { model: "faux/scripted", thinking: "off" },
				ttftTimeoutMs: 120,
				retryBaseDelayMs: 25,
			},
			(e) => events.push(e),
		);

		expect(firstAborted).toBe(true);
		expect(calls).toBe(2);
		expect(run.output).toEqual({ ok: true });
		expect(run.usage.error).toBeUndefined();
		const retryEv = events.flatMap((e) => (e.type === "model" && e.event.type === "retry" ? [e.event] : []))[0];
		expect(retryEv?.error).toContain("TTFT timeout");

		// Direct escalation test: stall (1x) -> provider error (must NOT reset) -> stall (2x) -> stall (4x cap) -> output (resets to 1x).
		let step = 0;
		const wrapped = withTtftWatchdog(() => {
			step++;
			const s = createAssistantMessageEventStream();
			if (step === 2) {
				queueMicrotask(() => {
					const err = makePartial();
					err.stopReason = "error";
					err.errorMessage = "503 high demand";
					s.push({ type: "error", reason: "error", error: err });
					s.end(err);
				});
			} else if (step === 5) {
				queueMicrotask(() => {
					const ok = makePartial();
					s.push({ type: "text_delta", contentIndex: 0, delta: "ok", partial: ok });
					s.push({ type: "done", reason: "stop", message: ok });
					s.end(ok);
				});
			}
			return s;
		}, 100);

		const m1 = await (await wrapped(dummyModel() as never, {} as never, {})).result();
		expect(m1.errorMessage).toContain("0.1s"); // 100ms (1x)
		const m2 = await (await wrapped(dummyModel() as never, {} as never, {})).result();
		expect(m2.errorMessage).toContain("503");
		const m3 = await (await wrapped(dummyModel() as never, {} as never, {})).result();
		expect(m3.errorMessage).toContain("0.2s"); // 200ms (2x, NOT reset by 503)
		const m4 = await (await wrapped(dummyModel() as never, {} as never, {})).result();
		expect(m4.errorMessage).toContain("0.4s"); // 400ms (4x cap)
		const m5 = await (await wrapped(dummyModel() as never, {} as never, {})).result();
		expect(m5.stopReason).toBe("stop");
		const m6 = await (await wrapped(dummyModel() as never, {} as never, {})).result();
		expect(m6.errorMessage).toContain("0.1s"); // reset back to 1x (100ms)
	});

	test("preserves reassigned usage and guards late provider callbacks after timeout, and TurnLog ignores empty block starts", async () => {
		const seenProviderEvents: string[] = [];
		const stalledStream = withTtftWatchdog(
			(_model, _ctx, options) => {
				const s = createAssistantMessageEventStream();
				const partial = makePartial();
				queueMicrotask(() => {
					s.push({ type: "start", partial });
					s.push({ type: "text_start", contentIndex: 0, partial });
					// Simulate Google adapter replacing partial.usage on a metadata-only chunk without emitting a new event.
					partial.usage = {
						input: 12_345,
						output: 0,
						cacheRead: 500,
						cacheWrite: 0,
						totalTokens: 12_845,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					};
				});
				// Simulate a late provider stream event arriving after timeout settlement.
				setTimeout(() => {
					options?.onProviderStreamEvent?.({ type: "late" }, _model);
				}, 130);
				return s;
			},
			60,
		);
		const stalledOut = await stalledStream(dummyModel() as never, {} as never, {
			onProviderStreamEvent: (ev: unknown) => {
				seenProviderEvents.push(JSON.stringify(ev));
			},
		});
		const stalledMsg = await stalledOut.result();
		await Bun.sleep(100);
		expect(stalledMsg.stopReason).toBe("error");
		expect(stalledMsg.errorMessage).toContain("TTFT timeout");
		expect(stalledMsg.usage.input).toBe(12_345);
		expect(stalledMsg.usage.cacheRead).toBe(500);
		expect(seenProviderEvents).toEqual([]);

		// TurnLog ignores empty text_start and only emits response on meaningful output.
		const logged: TurnEvent[] = [];
		const turns = new TurnLog((e) => logged.push(e));
		const partial = makePartial();
		turns.handle({ type: "turn_start" } as never);
		turns.handle({
			type: "message_update",
			message: partial,
			assistantMessageEvent: { type: "text_start", contentIndex: 0, partial },
		} as never);
		expect(logged.some((e) => e.type === "response")).toBe(false);
		turns.handle({
			type: "message_update",
			message: partial,
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "hi", partial },
		} as never);
		expect(logged.some((e) => e.type === "response")).toBe(true);
	});

	test("outer abort settles immediately as aborted while preserving partial content", async () => {
		const outer = new AbortController();
		const ignoringProvider = withTtftWatchdog(() => {
			const s = createAssistantMessageEventStream();
			const partial = makePartial(undefined, [{ type: "text", text: "partial reasoning" }]);
			queueMicrotask(() => {
				s.push({ type: "text_delta", contentIndex: 0, delta: "partial reasoning", partial });
			});
			return s;
		}, 5_000);

		const started = performance.now();
		const stream = await ignoringProvider(dummyModel() as never, {} as never, { signal: outer.signal });
		setTimeout(() => outer.abort(), 30);
		const msg = await stream.result();
		expect(performance.now() - started).toBeLessThan(1_000);
		expect(msg.stopReason).toBe("aborted");
		expect(msg.content).toEqual([{ type: "text", text: "partial reasoning" }]);

		// Already-aborted signal also settles immediately without arming a timer.
		const preAborted = await ignoringProvider(dummyModel() as never, {} as never, { signal: outer.signal });
		expect((await preAborted.result()).stopReason).toBe("aborted");
	});
});
