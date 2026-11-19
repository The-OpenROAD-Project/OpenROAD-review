/** Writes a run's files: review.md, findings.json and one transcript per stage. */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ReviewOutput } from "../core/review.ts";
import type { Target } from "../core/schema.ts";
import { renderMarkdown } from "./render.ts";

export function runDirFor(runsDir: string, target: Target, startedAt: string): string {
	const what =
		target.kind === "pr"
			? `pr-${target.pr}`
			: target.kind === "commit"
				? `commit-${target.head.slice(0, 12)}`
				: `range-${target.base.slice(0, 8)}-${target.head.slice(0, 8)}`;
	const stamp = startedAt.replace(/[-:]/g, "").replace(/\..*$/, "").replace("T", "-");
	return join(runsDir, what, `${target.head.slice(0, 12)}-${stamp}`);
}

export function writeRun(dir: string, output: ReviewOutput): void {
	mkdirSync(join(dir, "transcripts"), { recursive: true });
	writeFileSync(join(dir, "review.md"), renderMarkdown(output.result));
	writeFileSync(join(dir, "findings.json"), `${JSON.stringify(output.result, null, 2)}\n`);
	for (const [stage, messages] of Object.entries(output.transcripts))
		writeFileSync(join(dir, "transcripts", `${stage.replace(/[^a-z0-9-]+/gi, "_")}.json`), JSON.stringify(messages, null, 1));
}
