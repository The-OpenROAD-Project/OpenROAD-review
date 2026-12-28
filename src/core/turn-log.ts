/**
 * Turns pi's session events into one record per model request, so a slow or
 * stopped review shows where its time went.
 */
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { redactCloudProject } from "./redact.ts";

export interface TurnTokens {
	/** Input tokens that were not read from the cache. */
	input: number;
	cache_read: number;
	/** Output tokens including thinking. */
	output: number;
}

/** `turn` counts from 1. A retry repeats the same turn with the next `attempt`. */
export type TurnEvent =
	/** A model request was sent. */
	| { type: "request"; turn: number; attempt: number }
	/** The first output of that request arrived. `tokens` is updated in place while the rest streams. */
	| { type: "response"; turn: number; attempt: number; wait_seconds: number; tokens: TurnTokens }
	| {
			type: "turn";
			turn: number;
			attempt: number;
			/** Time to the first output, or to the end of a request that returned none. */
			wait_seconds: number;
			seconds: number;
			tokens: TurnTokens;
			error?: string;
	  }
	/** pi asks the model to summarize a session that nears the context window. */
	| { type: "compaction_start" }
	/** No `seconds`: pi gave up without a request. */
	| { type: "compaction"; seconds?: number; tokens: TurnTokens; error?: string }
	/** A request failed, and pi waits `delay_seconds` before the next attempt. No `turn`: the compaction request. */
	| { type: "retry"; turn?: number; retry: number; max_retries: number; delay_seconds: number; error: string };

const seconds = (ms: number) => Math.round(ms / 100) / 10;

const tokensOf = (u?: { input: number; cacheWrite: number; cacheRead: number; output: number }): TurnTokens =>
	u ? { input: u.input + u.cacheWrite, cache_read: u.cacheRead, output: u.output } : { input: 0, cache_read: 0, output: 0 };

/** True when a stream event carries actual model output (not just stream/block start or an error). */
export function isMeaningfulOutputEvent(event: { type: string; delta?: string }): boolean {
	switch (event.type) {
		case "text_delta":
		case "thinking_delta":
			return typeof event.delta === "string" && event.delta.length > 0;
		case "toolcall_start":
		case "toolcall_delta":
		case "toolcall_end":
		case "done":
			return true;
		default:
			return false;
	}
}

export class TurnLog {
	private turn = 0;
	private attempt = 1;
	private retrying = false;
	private sentAt = 0;
	private wait: number | undefined;
	private streamed = tokensOf();
	private compactedAt: number | undefined;
	/** An abort during a compaction: pi still announces the next turn, but never sends it. */
	private cancelled = false;

	constructor(private readonly emit: (e: TurnEvent) => void) {}

	handle(event: AgentSessionEvent): void {
		if (event.type === "agent_settled") {
			this.cancelled = false;
		} else if (this.cancelled && (event.type === "turn_start" || event.type === "message_end")) {
			return;
		} else if (event.type === "turn_start") {
			if (this.retrying) this.attempt++;
			else {
				this.turn++;
				this.attempt = 1;
			}
			this.retrying = false;
			this.sentAt = performance.now();
			this.wait = undefined;
			this.emit({ type: "request", turn: this.turn, attempt: this.attempt });
		} else if (event.type === "message_update" && event.message.role === "assistant") {
			if (this.wait !== undefined) {
				Object.assign(this.streamed, tokensOf(event.message.usage));
				return;
			}
			if (event.assistantMessageEvent && !isMeaningfulOutputEvent(event.assistantMessageEvent)) return;
			this.wait = seconds(performance.now() - this.sentAt);
			this.streamed = tokensOf(event.message.usage);
			this.emit({ type: "response", turn: this.turn, attempt: this.attempt, wait_seconds: this.wait, tokens: this.streamed });
		} else if (event.type === "message_end" && event.message.role === "assistant") {
			const { usage, stopReason, errorMessage } = event.message;
			const total = seconds(performance.now() - this.sentAt);
			// These stop reasons end a request without a usable answer.
			const failed = stopReason === "error" || stopReason === "aborted" || stopReason === "length";
			this.emit({
				type: "turn",
				turn: this.turn,
				attempt: this.attempt,
				wait_seconds: this.wait ?? total,
				seconds: total,
				tokens: tokensOf(usage),
				error: failed ? redactCloudProject(errorMessage || stopReason) : undefined,
			});
		} else if (event.type === "auto_retry_start") {
			this.retrying = true;
			this.emit({
				type: "retry",
				turn: this.turn,
				retry: event.attempt,
				max_retries: event.maxAttempts,
				delay_seconds: seconds(event.delayMs),
				error: redactCloudProject(event.errorMessage),
			});
		} else if (event.type === "auto_retry_end") {
			this.retrying = false;
		} else if (event.type === "compaction_start") {
			this.compactedAt = performance.now();
			this.emit({ type: "compaction_start" });
		} else if (event.type === "summarization_retry_scheduled") {
			this.emit({
				type: "retry",
				retry: event.attempt,
				max_retries: event.maxAttempts,
				delay_seconds: seconds(event.delayMs),
				error: redactCloudProject(event.errorMessage),
			});
		} else if (event.type === "summarization_retry_attempt_start") {
			this.emit({ type: "compaction_start" });
		} else if (event.type === "compaction_end") {
			this.cancelled = event.aborted;
			this.emit({
				type: "compaction",
				seconds: this.compactedAt === undefined ? undefined : seconds(performance.now() - this.compactedAt),
				tokens: tokensOf(event.result?.usage),
				error: event.errorMessage ? redactCloudProject(event.errorMessage) : event.aborted ? "aborted" : undefined,
			});
			this.compactedAt = undefined;
		}
	}
}
