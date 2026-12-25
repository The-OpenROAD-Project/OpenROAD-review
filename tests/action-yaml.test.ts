/** Checks the parts of the timeout that live in YAML: the review step's script and the job limits. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

interface Step {
	id?: string;
	name?: string;
	run?: string;
	with?: Record<string, string>;
	env?: Record<string, string>;
}

function readYaml<T>(path: string): T {
	return Bun.YAML.parse(readFileSync(join(import.meta.dir, "..", path), "utf8")) as T;
}

const action = readYaml<{ inputs: Record<string, { default: string }>; runs: { steps: Step[] } }>("action.yml");
const reviewStep = action.runs.steps.find((s) => s.id === "review")!;

/** Minutes the job keeps for setup and for posting the notice. */
const RESERVE_MINUTES = 5;
/** The App token that posts the notice expires after one hour. */
const APP_TOKEN_MAX_JOB_MINUTES = 55;

describe("job limits leave time to post the timeout notice", () => {
	const limit = Number(action.inputs.timeout_minutes!.default);

	test("the review may take 45 minutes", () => {
		expect(limit).toBe(45);
	});

	test.each([".github/workflows/pr-review.yml", ".github/workflows/review.yml"])("%s", (path) => {
		const { jobs } = readYaml<{ jobs: { review: { "timeout-minutes": number; steps: Step[] } } }>(path);
		// Both jobs use the action's default.
		expect(jobs.review.steps.find((s) => s.id === "review")!.with).not.toHaveProperty("timeout_minutes");
		expect(jobs.review["timeout-minutes"] - limit).toBeGreaterThanOrEqual(RESERVE_MINUTES);
		expect(jobs.review["timeout-minutes"]).toBeLessThanOrEqual(APP_TOKEN_MAX_JOB_MINUTES);
	});

	test("documented callers", () => {
		const examples = [...readFileSync(join(import.meta.dir, "../docs/ci.md"), "utf8").matchAll(/^ {4}timeout-minutes: (\d+)$/gm)];
		expect(examples.length).toBe(2);
		for (const [, minutes] of examples) {
			expect(Number(minutes) - limit).toBeGreaterThanOrEqual(RESERVE_MINUTES);
			expect(Number(minutes)).toBeLessThanOrEqual(APP_TOKEN_MAX_JOB_MINUTES);
		}
	});
});

test("finalize receives the timeout signals", () => {
	const finalize = action.runs.steps.find((s) => s.name === "Finalize review")!;
	expect(finalize.env).toMatchObject({
		CHECKOUT_OUTCOME: "${{ steps.checkout.outcome }}",
		REVIEW_OUTCOME: "${{ steps.review.outcome }}",
		REVIEW_TIMED_OUT: "${{ steps.review.outputs.timed_out }}",
		DEADLINE: "${{ steps.gate.outputs.deadline }}",
	});
	expect(action.runs.steps.some((s) => s.id === "checkout")).toBe(true);
});

// The script needs GNU coreutils, which the Linux runners have.
describe.skipIf(process.platform !== "linux")("review step script", () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "or-review-step-"));
	});
	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	/** Runs the step with `reviewer` (a shell script) in place of the CLI. */
	async function runStep(reviewer: string, secondsLeft: number) {
		const bin = join(dir, "bin");
		mkdirSync(bin);
		writeFileSync(join(bin, "bun"), `#!/bin/bash\n${reviewer}\n`);
		chmodSync(join(bin, "bun"), 0o755);
		const output = join(dir, "output");
		writeFileSync(output, "");
		const proc = Bun.spawn(["bash", "--noprofile", "--norc", "-eo", "pipefail", "-c", reviewStep.run!], {
			env: {
				...Object.fromEntries(Object.keys(reviewStep.env!).map((name) => [name, ""])),
				PATH: `${bin}:${process.env.PATH}`,
				GITHUB_WORKSPACE: dir,
				GITHUB_OUTPUT: output,
				HEAD_SHA: "cafe",
				SOFT_DEADLINE: "1111",
				DEADLINE: String(Math.floor(Date.now() / 1000) + secondsLeft),
			},
			stdout: "ignore",
			stderr: "ignore",
		});
		const code = await proc.exited;
		const outputs = readFileSync(output, "utf8");
		// The caller uploads the transcript from here, also after a hard stop.
		expect(outputs).toMatch(/^review_dir=.+$/m);
		return { code, timedOut: outputs.includes("timed_out=true") };
	}

	test("stops a review at the deadline and reports the timeout", async () => {
		expect(await runStep("exec sleep 60", 2)).toEqual({ code: 1, timedOut: true });
	});

	test("reports a timeout when the checkout used all the time", async () => {
		expect(await runStep("exit 0", -1)).toEqual({ code: 1, timedOut: true });
	});

	test("passes on the exit code of a review that ends in time", async () => {
		expect(await runStep("exit 0", 60)).toEqual({ code: 0, timedOut: false });
	});

	test("reports a timeout when the reviewer submitted nothing before the limit", async () => {
		expect(await runStep("exit 124", 60)).toEqual({ code: 1, timedOut: true });
	});

	test("passes both limits to the CLI", async () => {
		const args = join(dir, "args");
		await runStep(`echo "$*" > '${args}'`, 60);
		expect(readFileSync(args, "utf8")).toMatch(/ --soft-deadline 1111 --deadline \d+ /);
	});

	test("does not report a failed or killed review as a timeout", async () => {
		expect(await runStep("kill -KILL $$", 60)).toEqual({ code: 137, timedOut: false });
	});
});
