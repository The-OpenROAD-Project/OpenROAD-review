/**
 * Makes a review that runs long submit what it has verified.
 *
 * The caller owns the hard stop (`timeout` in action.yml), which kills any
 * stuck process. Before it, a pi session gets two cooperative limits and a
 * pre-deadline cutoff:
 * 1. Soft stop: a steering message asks for `submit`. pi delivers it before the
 *    next model request, so a turn in flight ends first.
 * 2. Last call: the turn in flight is aborted, and a new prompt offers only
 *    `submit`. A model that answers the soft stop without a submit gets it at once.
 * 3. Pre-deadline cutoff: up to 45s before `hard`, unfinished sessions are
 *    aborted (and multi-model stages race a fallback timer) so completed
 *    sibling stages still persist and post.
 */
import type { AgentSession } from "@earendil-works/pi-coding-agent";

/** Both times are in epoch ms, and `soft` is before `hard`. */
export interface Deadline {
	/** When to ask the reviewer to stop and submit. */
	soft: number;
	/** When the caller kills the process. */
	hard: number;
}

/** A deadline further away than this is a wrong unit, such as milliseconds. */
const MAX_DEADLINE_MS = 24 * 60 * 60_000;

const SUBMIT_VERIFIED = [
	"Call `submit` now with only the findings you have already verified.",
	"Leave out what you have not proven, or submit it as a `question` if the risk is real.",
	"If you have verified nothing, submit an empty list.",
	"Your review is incomplete, so set `merge_assessment.verdict` to `human-review` and name in `focus` the places you did not check.",
	"If the task lists hygiene checks, report each one you did not finish as `n/a` and say so in its note.",
].join(" ");
export const SOFT_STOP_MESSAGE = `Your time is up. Stop investigating and do not call any other tool. ${SUBMIT_VERIFIED}`;
export const LAST_CALL_MESSAGE = `The investigation has ended and \`submit\` is the only tool left. ${SUBMIT_VERIFIED}`;

/** Thrown when `--deadline` is already at or before `now`. */
export class DeadlineExpiredError extends Error {
	constructor(hard: string) {
		super(`--deadline ${hard} has already passed`);
		this.name = "DeadlineExpiredError";
	}
}

/** Reads `--soft-deadline` and `--deadline` (epoch seconds). They work only as a pair. */
export function parseDeadline(soft: string | undefined, hard: string | undefined, now = Date.now()): Deadline | undefined {
	if (soft === undefined && hard === undefined) return undefined;
	if (soft === undefined || hard === undefined) throw new Error("--soft-deadline and --deadline must be given together");
	const epochMs = (flag: string, value: string) => {
		if (!/^\d+$/.test(value)) throw new Error(`${flag} must be a time in epoch seconds, got ${JSON.stringify(value)}`);
		return Number(value) * 1000;
	};
	const deadline = { soft: epochMs("--soft-deadline", soft), hard: epochMs("--deadline", hard) };
	if (deadline.soft >= deadline.hard) throw new Error("--soft-deadline must be before --deadline");
	if (deadline.hard <= now) throw new DeadlineExpiredError(hard);
	if (deadline.hard - now > MAX_DEADLINE_MS) throw new Error(`--deadline ${hard} is more than 24 hours away. Give it in epoch seconds`);
	return deadline;
}

/** Two thirds of the way from the soft stop to the hard one: the rest is for one short turn, its retries, a context compaction if needed, and posting. */
export function lastCallTime({ soft, hard }: Deadline): number {
	return soft + ((hard - soft) * 2) / 3;
}

/** Final in-process abort before the external hard deadline so finished sibling stages have time to persist, post, and label. */
export function hardCutoffTime(d: Deadline): number {
	const remaining = Math.max(0, d.hard - lastCallTime(d));
	return d.hard - Math.min(45_000, Math.floor(remaining / 4));
}

/** Applies the soft stop, last call, and pre-deadline cutoff timers to one session. The owner must call `stop()` on every exit path. */
export class DeadlineGuard {
	/** The time for the last call has come. */
	expired = false;
	/** The hard cutoff fired; no further prompts should run. */
	hardStopped = false;
	private asked = false;
	private runEnded = false;
	private submittedEarly: boolean | undefined;
	private readonly timers: ReturnType<typeof setTimeout>[];

	constructor(
		private readonly session: AgentSession,
		deadline: Deadline,
		private readonly submitted: () => boolean,
		private readonly report: (message: string) => void,
	) {
		const now = Date.now();
		this.timers = [
			setTimeout(() => this.softStop(), Math.max(0, deadline.soft - now)),
			setTimeout(() => this.cutOff(), Math.max(0, lastCallTime(deadline) - now)),
			setTimeout(() => this.hardStop(), Math.max(0, hardCutoffTime(deadline) - now)),
		];
		// pi's loop does not check for an abort between a tool call and the next
		// turn, so without this it would still compact the session or log an empty turn.
		const finishTurn = session.agent.finishTurn;
		session.agent.finishTurn = async (turn, signal) => {
			const decision = await finishTurn?.(turn, signal);
			return this.runEnded ? { action: "end" as const } : decision || undefined;
		};
	}

	/** The model has been told to stop, so whatever it submits now covers only part of the review. */
	get stoppedEarly(): boolean {
		return this.submittedEarly ?? (this.expired || (this.asked && this.session.getSteeringMessages().length === 0));
	}

	private softStop(): void {
		if (this.submitted()) return this.endRun();
		this.report("soft time limit reached; asking the reviewer to submit its verified findings");
		void this.session.steer(SOFT_STOP_MESSAGE).then(() => {
			// `submit` can be accepted while the message is being queued.
			if (this.submitted()) this.endRun();
			else this.asked = true;
		});
	}

	private cutOff(): void {
		if (this.submitted()) return this.endRun();
		this.expired = true;
		this.report("still no submit; aborting the current turn for one last request");
		this.endRun();
	}

	private hardStop(): void {
		if (this.submitted()) return this.endRun();
		this.expired = true;
		this.hardStopped = true;
		this.report("hard cutoff reached; aborting unfinished stage so completed reviewers can post");
		this.endRun();
	}

	/** Aborts the run. A queued soft-stop message would otherwise join the next prompt. */
	private endRun(): void {
		this.runEnded = true;
		this.session.clearQueue();
		void this.session.abort();
	}

	/**
	 * Call when `submit` is accepted. Latches `stoppedEarly` before the caller
	 * clears the steering queue and aborts the session so pi skips any closing
	 * or post-submit compaction turn.
	 */
	accepted(): void {
		if (this.submittedEarly !== undefined) return;
		this.submittedEarly = this.stoppedEarly;
		if (this.asked || this.expired) this.endRun();
	}

	/** Prompts for `submit` alone, with little thinking: the work is already done. */
	async lastCall(): Promise<void> {
		this.runEnded = false;
		this.session.setActiveToolsByName(["submit"]);
		if (this.session.thinkingLevel !== "off") this.session.setThinkingLevel("low");
		await this.session.prompt(LAST_CALL_MESSAGE);
	}

	stop(): void {
		for (const timer of this.timers) clearTimeout(timer);
	}
}
