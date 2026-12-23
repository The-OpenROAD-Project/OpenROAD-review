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

describe("job limits leave time to post the timeout notice", () => {
	test("reusable workflow", () => {
		const { jobs } = readYaml<{ jobs: { review: { "timeout-minutes": number; steps: Step[] } } }>(
			".github/workflows/pr-review.yml",
		);
		const limit = Number(jobs.review.steps.find((s) => s.id === "review")!.with!.timeout_minutes);
		expect(jobs.review["timeout-minutes"] - limit).toBeGreaterThanOrEqual(RESERVE_MINUTES);
	});

	test("direct callers with the documented 30-minute job", () => {
		expect(30 - Number(action.inputs.timeout_minutes!.default)).toBeGreaterThanOrEqual(RESERVE_MINUTES);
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
				DEADLINE: String(Math.floor(Date.now() / 1000) + secondsLeft),
			},
			stdout: "ignore",
			stderr: "ignore",
		});
		return { code: await proc.exited, timedOut: readFileSync(output, "utf8").includes("timed_out=true") };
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

	test("does not report a failed or killed review as a timeout", async () => {
		expect(await runStep("kill -KILL $$", 60)).toEqual({ code: 137, timedOut: false });
	});
});

test("reviews ask for the priority tier unless the caller chooses another", () => {
	const { on } = readYaml<{ on: { workflow_call: { inputs: Record<string, { default: string }> } } }>(
		".github/workflows/pr-review.yml",
	);
	expect(on.workflow_call.inputs.service_tier!.default).toBe("priority");
	expect(action.inputs.service_tier!.default).toBe("priority");
	expect(reviewStep.env!.INPUT_SERVICE_TIER).toBe("${{ inputs.service_tier }}");
	expect(reviewStep.run).toContain('"--service-tier" "${INPUT_SERVICE_TIER}"');
});
