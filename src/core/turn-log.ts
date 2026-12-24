/**
 * Turns pi's session events into one record per model request, so a slow or
 * stopped review shows where its time went. pi drops a failed request from the
 * transcript when it retries, so this is the only place that shows it.
 */
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";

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
	/** The first output of that request arrived. */
	| { type: "response"; turn: number; attempt: number; wait_seconds: number }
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
	/** The request failed, and pi waits `delay_seconds` before the next attempt. */
	| { type: "retry"; turn: number; retry: number; max_retries: number; delay_seconds: number };

const seconds = (ms: number) => Math.round(ms / 100) / 10;

export class TurnLog {
	private turn = 0;
	private attempt = 1;
	private retrying = false;
	private sentAt = 0;
	private wait: number | undefined;

	constructor(private readonly emit: (e: TurnEvent) => void) {}

	handle(event: AgentSessionEvent): void {
		if (event.type === "turn_start") {
			if (this.retrying) this.attempt++;
			else {
				this.turn++;
				this.attempt = 1;
			}
			this.retrying = false;
			this.sentAt = performance.now();
			this.wait = undefined;
			this.emit({ type: "request", turn: this.turn, attempt: this.attempt });
		} else if (event.type === "message_update" && this.wait === undefined) {
			this.wait = seconds(performance.now() - this.sentAt);
			this.emit({ type: "response", turn: this.turn, attempt: this.attempt, wait_seconds: this.wait });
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
				tokens: { input: usage.input + usage.cacheWrite, cache_read: usage.cacheRead, output: usage.output },
				error: failed ? (errorMessage ?? stopReason) : undefined,
			});
		} else if (event.type === "auto_retry_start") {
			this.retrying = true;
			this.emit({
				type: "retry",
				turn: this.turn,
				retry: event.attempt,
				max_retries: event.maxAttempts,
				delay_seconds: seconds(event.delayMs),
			});
		} else if (event.type === "auto_retry_end") {
			this.retrying = false;
		}
	}
}
