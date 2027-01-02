#!/usr/bin/env bun
/** The `openroad-review` command. */
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { runBench } from "../bench/bench.ts";
import { compareRuns } from "../bench/compare.ts";
import { OPENROAD_REVIEW_HOME, resolveModel } from "../core/agent.ts";
import { DeadlineExpiredError, parseDeadline } from "../core/deadline.ts";
import { parseLabelSpecs } from "../core/labels.ts";
import { loadProfile, type Profile } from "../core/profile.ts";
import { review, reviewModelsFor, TOOL_VERSION } from "../core/review.ts";
import { assertLocalExecAllowed } from "../core/tools.ts";
import type { TurnEvent } from "../core/turn-log.ts";
import { gitRaw } from "../source/git.ts";
import {
	addPullRequestLabels,
	buildReviewPayload,
	type PostedPullRequestReview,
	PostReviewError,
	postPullRequestReview,
	writePostedReceipt,
} from "../source/github-post.ts";
import { detectRepoFromGit } from "../source/repo-context.ts";
import { parsePrArg, parseRange, resolveTarget, type TargetSpec } from "../source/target.ts";
import { CONFIG_PATH, loadConfig, profileDir, REPO_ROOT } from "./config.ts";
import { renderSummary } from "./render.ts";
import { runDirFor, writeRun, writeTranscript } from "./runs.ts";
import { stepSummary, stopLine, tierNote, traceLines } from "./trace.ts";

const HELP = `openroad-review ${TOOL_VERSION}: parallel multi-model AI code reviewer. Writes a draft by default; posts to GitHub only with --post.

Usage:
  openroad-review <pr-number | pr-url>       review a pull request
  openroad-review --commit <sha>             review one commit
  openroad-review --range <base>..<head>     review a range (e.g. origin/main..my-branch)
  openroad-review bench [--only id,id]       run the benchmark and report recall
                             [--resume <run-dir>] continue an interrupted run in its directory
  openroad-review bench-compare <dir>...     compare benchmark runs: recall, tokens, tools, time, cost
  openroad-review doctor                     check the setup
  openroad-review config                     print the resolved configuration

Options:
  --repo-path <dir>    local git clone (default: current git repo, OPENROAD_REVIEW_REPO_PATH, or config)
  --checkout <dir>     existing branch checkout to inspect directly (e.g. in CI)
  --expect-head <sha>  fail unless the resolved head commit (and --checkout HEAD) matches this exact SHA
  --base-sha <sha>     known PR base commit SHA (skips redundant git fetch when already in the checkout)
  --profile <dir>      optional profile overlay (default: none; uses in-repo docs & skills)
  --engine pi|agy      agent harness (default pi; agy kept for benchmarking)
  --model <p/id,...>   model(s) for review, comma-separated (default: neon, helium, hydrogen on pi)
  --thinking <level>   thinking level: off, low, medium, high (default high)
  --service-tier <t>   service tier for google/* models: standard, priority (default: standard)
  --allow-exec         local-only: enable shell & file edit tools in isolated checkout (blocked in CI)
  --trust-head-docs    load in-repo docs/skills from head instead of base (local dev only)
  --labels <list>      optional allowlist of PR labels the reviewer may assign (comma- or newline-separated;
                       use one "name: description" per line for hints); applied to GitHub only with --post
  --post               post findings as a GitHub PR COMMENT review with inline comments (PR targets only)
  --soft-deadline <t>  epoch seconds when the reviewer must stop and submit its verified findings;
                       the review then says that it stopped early (needs --deadline)
  --deadline <t>       epoch seconds when the caller kills this process; exits 124 when the deadline
                       has passed or nothing was submitted before it (one review with --engine pi only)
  --cases <file>       benchmark cases (default bench/openroad/cases.json)
  --json               print findings.json to stdout instead of the summary
  --trace              log every tool call, thought summary, interim message, and the timing, tokens,
                       retries and errors of every model turn (audit log; CI uses it)

Config: ${CONFIG_PATH}
Keys:   GEMINI_API_KEY (default models), GOOGLE_CLOUD_API_KEY or ADC (google-vertex/*), ANTHROPIC_API_KEY or OPENAI_API_KEY for other providers.`;

function log(s: string) {
	process.stderr.write(`${s}\n`);
}

/** What `timeout` returns when it stops a command, so action.yml treats both cases as a timeout. */
const EXIT_TIMED_OUT = 124;

function die(msg: string, code = 1): never {
	log(`error: ${msg}`);
	process.exit(code);
}

async function resolveRepoPath(configured: string | undefined): Promise<string | undefined> {
	if (configured) return configured;
	const top = await gitRaw(process.cwd(), ["rev-parse", "--show-toplevel"]);
	return top.code === 0 ? top.stdout.trim() : undefined;
}

async function doctor(cfg: ReturnType<typeof loadConfig>): Promise<number> {
	let bad = 0;
	const check = (ok: boolean, label: string, fix?: string) => {
		log(`${ok ? "ok  " : "FAIL"} ${label}${!ok && fix ? `\n     → ${fix}` : ""}`);
		if (!ok) bad++;
	};
	check((await gitRaw(".", ["--version"])).code === 0, "git on PATH", "install git");
	const gh = Bun.spawnSync(["gh", "auth", "status"], { stdout: "ignore", stderr: "ignore" });
	check(gh.exitCode === 0, "gh installed and signed in (needed for PR numbers / --post)", "install gh and run `gh auth login`");
	if (cfg.engine === "agy") {
		const agy = Bun.spawnSync(["agy", "--version"], { stdout: "ignore", stderr: "ignore" });
		check(agy.exitCode === 0, "agy CLI on PATH", "install agy or use --engine pi");
	}
	let profile: Profile | undefined;
	if (cfg.profile) {
		try {
			profile = loadProfile(profileDir(cfg.profile));
			check(
				true,
				`profile ${profile.name}@${profile.fingerprint}: ${profile.lanes.length} focuses, ${profile.maintainers.length} module notes, ${profile.hygieneChecks.length} hygiene checks`,
			);
		} catch (e) {
			check(false, `profile ${cfg.profile}`, (e as Error).message);
		}
	} else {
		check(true, "profile: none (zero-config in-repo docs & skills mode)");
	}
	const repoPath = await resolveRepoPath(cfg.repoPath);
	const repoOk = !!repoPath && existsSync(join(repoPath, ".git"));
	check(repoOk, `repo clone: ${repoPath ?? "(not set)"}`, `run inside a git repo, pass --repo-path, or set repo_path in ${CONFIG_PATH}`);
	if (repoOk) {
		const detected = profile ? { repo: profile.repo, remoteUrl: profile.remoteUrl } : await detectRepoFromGit(repoPath!);
		if (detected.remoteUrl) {
			const remote = await gitRaw(repoPath!, ["ls-remote", "--exit-code", detected.remoteUrl, "HEAD"]);
			check(remote.code === 0, `remote reachable: ${detected.remoteUrl}`, remote.stderr.trim());
		}
	}
	const models = [cfg.models.default, ...(cfg.models.reviews ?? []), ...Object.values(cfg.models.stages ?? {})];
	for (const m of new Set(models.map((x) => x.model))) {
		try {
			const { rt, model } = await resolveModel(m);
			const available = (await rt.getAvailable(model.provider)).some((x) => x.id === model.id);
			const keyHint =
				model.provider === "google"
					? "GEMINI_API_KEY"
					: model.provider === "google-vertex"
						? "GOOGLE_CLOUD_API_KEY, or a credentials file (GOOGLE_APPLICATION_CREDENTIALS or ~/.config/gcloud/application_default_credentials.json) + GOOGLE_CLOUD_PROJECT + GOOGLE_CLOUD_LOCATION"
						: `the ${model.provider} API key`;
			check(available, `model ${m}`, `no credentials for ${model.provider}: set ${keyHint}`);
		} catch (e) {
			check(false, `model ${m}`, (e as Error).message);
		}
	}
	log(bad ? `\n${bad} problem(s).` : "\nReady.");
	return bad ? 1 : 0;
}

async function main(argv: string[]): Promise<number> {
	const { values, positionals } = parseArgs({
		args: argv,
		allowPositionals: true,
		options: {
			commit: { type: "string" },
			range: { type: "string" },
			"repo-path": { type: "string" },
			checkout: { type: "string" },
			"expect-head": { type: "string" },
			"base-sha": { type: "string" },
			"soft-deadline": { type: "string" },
			deadline: { type: "string" },
			profile: { type: "string" },
			engine: { type: "string" },
			model: { type: "string" },
			thinking: { type: "string" },
			"service-tier": { type: "string" },
			cases: { type: "string" },
			only: { type: "string" },
			resume: { type: "string" },
			"allow-exec": { type: "boolean" },
			"trust-head-docs": { type: "boolean" },
			labels: { type: "string" },
			post: { type: "boolean" },
			json: { type: "boolean" },
			trace: { type: "boolean" },
			help: { type: "boolean", short: "h" },
			version: { type: "boolean" },
		},
	});
	if (values.help) return log(HELP), 0;
	if (values.version) return log(TOOL_VERSION), 0;
	const cfg = loadConfig({
		repoPath: values["repo-path"] ?? values.checkout,
		profile: values.profile,
		engine: values.engine,
		model: values.model,
		thinking: values.thinking,
		serviceTier: values["service-tier"],
	});
	const command = positionals[0];

	if (command === "doctor") return doctor(cfg);
	if (command === "bench-compare") {
		const dirs = positionals.slice(1);
		if (dirs.length === 0) die("bench-compare needs one or more benchmark run directories");
		const md = compareRuns(dirs);
		const outDir = join(OPENROAD_REVIEW_HOME, "bench");
		mkdirSync(outDir, { recursive: true });
		const out = join(outDir, `compare-${new Date().toISOString().replace(/[-:]/g, "").replace(/\..*$/, "")}.md`);
		writeFileSync(out, md);
		console.log(md);
		log(`Written to ${out}`);
		return 0;
	}
	if (command === "config") {
		console.log(JSON.stringify({ config_file: CONFIG_PATH, home: OPENROAD_REVIEW_HOME, ...cfg }, null, 2));
		return 0;
	}

	const allowExec = Boolean(values["allow-exec"]);
	if (allowExec) {
		assertLocalExecAllowed();
		if (cfg.engine !== "pi") die("--allow-exec is only supported with --engine pi.");
	}

	const hasDeadlineFlags = values["soft-deadline"] !== undefined || values.deadline !== undefined;
	if (hasDeadlineFlags && command === "bench") die("--deadline applies to one review, not to bench.");
	if (hasDeadlineFlags && cfg.engine !== "pi") die("--deadline is only supported with --engine pi.");
	if (values.labels !== undefined && command === "bench") die("--labels applies to one review, not to bench.");

	const loadRepoContext = async () => {
		const repoPath = await resolveRepoPath(cfg.repoPath);
		if (!repoPath) die(`no git repo found; run inside a clone, pass --repo-path, or set repo_path in ${CONFIG_PATH}`);
		const profile = cfg.profile ? loadProfile(profileDir(cfg.profile)) : undefined;
		return { repoPath, profile };
	};

	if (command === "bench") {
		const { repoPath, profile } = await loadRepoContext();
		const casesPath = values.cases ?? join(REPO_ROOT, "bench", "openroad", "cases.json");
		const { dir, results } = await runBench({
			casesPath,
			resumeDir: values.resume,
			only: values.only?.split(","),
			repoPath,
			profile,
			models: cfg.models,
			engine: cfg.engine,
			outRoot: join(OPENROAD_REVIEW_HOME, "bench"),
			log,
		});
		const scored = results.filter((r) => !r.error);
		log(`\nRecall ${scored.filter((r) => r.hit).length}/${scored.length}. Report: ${join(dir, "summary.md")}`);
		return 0;
	}

	let spec: TargetSpec;
	if (values.commit) spec = { kind: "commit", rev: values.commit };
	else if (values.range) {
		const r = parseRange(values.range);
		if (!r) die(`--range must look like base..head, got ${values.range}`);
		spec = { kind: "range", ...r };
	} else if (command) {
		const pr = parsePrArg(command);
		if (!pr) die(`unknown command or PR "${command}"; see --help`);
		spec = { kind: "pr", ...pr };
	} else return log(HELP), 1;

	if (values.post && spec.kind !== "pr") {
		die("--post is only supported when reviewing a pull request (<pr-number | pr-url>).");
	}

	const expectHead = values["expect-head"]?.trim();
	if (values["expect-head"] !== undefined && (!expectHead || !/^[0-9a-f]{40}$/i.test(expectHead))) {
		die(`--expect-head must be a 40-character commit SHA, got ${JSON.stringify(values["expect-head"])}`);
	}

	const baseSha = values["base-sha"]?.trim();
	if (values["base-sha"] !== undefined && (!baseSha || !/^[0-9a-f]{40}$/i.test(baseSha))) {
		die(`--base-sha must be a 40-character commit SHA, got ${JSON.stringify(values["base-sha"])}`);
	}

	const deadline = parseDeadline(values["soft-deadline"], values.deadline);
	const labelSpecs = parseLabelSpecs(values.labels);
	const { repoPath, profile } = await loadRepoContext();

	log(`Resolving ${spec.kind}…`);
	const detected = profile ? { repo: profile.repo, remoteUrl: profile.remoteUrl } : await detectRepoFromGit(repoPath);
	const target = await resolveTarget(spec, {
		repoPath,
		repo: detected.repo,
		remoteUrl: detected.remoteUrl,
		strictRepo: Boolean(profile),
		expectHead,
		baseSha,
	});
	const reviewModels = reviewModelsFor(cfg.models);
	log(
		`Reviewing ${target.base.slice(0, 12)}..${target.head.slice(0, 12)}: ${target.files.length} files, +${target.additions} −${target.deletions}; ${reviewModels.length > 1 ? "models" : "model"} ${reviewModels.map((m) => m.model).join(", ")}, ${cfg.engine}${allowExec ? ", local-exec" : ""}`,
	);
	const dir = runDirFor(cfg.runsDir, target, new Date().toISOString());
	const lastTurnByStage = new Map<string, { event: TurnEvent; at: number }>();
	const finishedStages = new Set<string>();
	// The default action would kill the run without a word about the request in flight.
	for (const [signal, code] of [["SIGTERM", 143], ["SIGINT", 130]] as const) {
		process.once(signal, () => {
			const active = [...lastTurnByStage.entries()].filter(([stage]) => !finishedStages.has(stage));
			if (active.length === 0) {
				log(
					finishedStages.size > 0
						? `Stopped by ${signal} after the review stages finished.`
						: stopLine(signal, undefined, 0),
				);
			} else if (active.length === 1) {
				const [, last] = active[0]!;
				const seconds = Math.round((performance.now() - last.at) / 100) / 10;
				log(stopLine(signal, last.event, seconds));
			} else {
				for (const [stage, last] of active) {
					const seconds = Math.round((performance.now() - last.at) / 100) / 10;
					log(`[${stage}] ${stopLine(signal, last.event, seconds)}`);
				}
			}
			process.exit(code);
		});
	}
	const output = await review({
		target,
		repoPath,
		profile,
		models: cfg.models,
		engine: cfg.engine,
		checkoutDir: values.checkout,
		expectHead,
		allowExec,
		trustHeadDocs: Boolean(values["trust-head-docs"]),
		labels: labelSpecs.length > 0 ? labelSpecs : undefined,
		deadline,
		onEvent: (e) => {
			if (values.trace) for (const line of traceLines(e)) log(`    ${line}`);
			if (e.type === "message") writeTranscript(dir, e.stage, e.transcript);
			if (e.type === "model") lastTurnByStage.set(e.stage, { event: e.event, at: performance.now() });
			if (e.type === "deadline") log(`  ! ${e.stage}: ${e.message}`);
			if (e.type === "start") log(`  … ${e.stage}`);
			if (e.type === "end") {
				finishedStages.add(e.stage);
				log(
					`  ${e.usage.error ? "✗" : "✓"} ${e.stage} (${e.usage.seconds}s, ${e.usage.tool_calls} tool calls, $${e.usage.cost_usd.toFixed(2)}${tierNote(e.usage)})${e.usage.error ? `: ${e.usage.error}` : ""}`,
				);
			}
		},
	});
	writeRun(dir, output);
	const summaryFile = process.env.GITHUB_STEP_SUMMARY;
	if (values.trace && summaryFile) appendFileSync(summaryFile, stepSummary(output.result));

	const failed = output.result.usage.filter((u) => u.error);
	if (failed.length === output.result.usage.length) {
		// An incomplete review must never look like a clean one on the PR.
		log(`Review did not complete (${failed.map((u) => `${u.stage}: ${u.error}`).join("; ")}); nothing posted. Draft: ${join(dir, "review.md")}`);
		return output.timedOut ? EXIT_TIMED_OUT : 1;
	}
	if (failed.length > 0) {
		log(`Warning: ${failed.length} of ${output.result.usage.length} model review(s) did not complete (${failed.map((u) => `${u.stage}: ${u.error}`).join("; ")}).`);
	}

	if (values.post && target.pr !== undefined) {
		const repo = target.repo;
		const pr = target.pr;
		let inline = true;
		let posted: PostedPullRequestReview | undefined;
		// A finished review is expensive; do not lose it to one bad response.
		for (let attempt = 1; !posted; attempt++) {
			try {
				posted = await postPullRequestReview(repo, pr, buildReviewPayload(output.result, output.diff, { inline }));
			} catch (err) {
				if (err instanceof PostReviewError && err.unprocessable && inline) {
					// GitHub refused an inline placement or inline comment length: post every finding in the capped body.
					log(`GitHub rejected the inline comments (${err.detail}); posting all findings in the review body.`);
					inline = false;
				} else if (attempt < 3 && !(err instanceof PostReviewError && err.unprocessable)) {
					log(`Posting the review failed (${err instanceof Error ? err.message : String(err)}); retrying.`);
					await Bun.sleep(10_000 * attempt);
				} else {
					throw err;
				}
			}
		}
		const postedPath = join(dir, "posted.json");
		// Persist the review receipt immediately so a timeout or kill during
		// optional labeling cannot make finalize report that nothing was posted.
		writePostedReceipt(postedPath, posted);
		log(`Posted PR review (${posted.inlineCount} inline comment(s))${posted.url ? `: ${posted.url}` : ""}`);

		if (output.result.labels && output.result.labels.length > 0) {
			const remainingMs = deadline ? deadline.hard - Date.now() - 2_000 : 30_000;
			if (remainingMs <= 1_000) {
				log("warning: skipping PR labels because the deadline is imminent.");
				writePostedReceipt(postedPath, posted, []);
			} else {
				try {
					const res = await addPullRequestLabels(repo, pr, output.result.labels, {
						timeoutMs: Math.min(30_000, remainingMs),
					});
					writePostedReceipt(postedPath, posted, res.applied);
					if (res.missing.length > 0) {
						log(`warning: skipped label(s) not found in ${repo}: ${res.missing.join(", ")}`);
					}
					if (res.applied.length > 0) {
						log(`Added PR label(s): ${res.applied.join(", ")}`);
					}
				} catch (err) {
					writePostedReceipt(postedPath, posted, []);
					log(`warning: failed to add PR label(s) (${err instanceof Error ? err.message : String(err)})`);
				}
			}
		}
	}

	if (values.json) console.log(JSON.stringify(output.result, null, 2));
	else log(renderSummary(output.result, join(dir, "review.md")));
	return 0;
}

// If the event loop drains while a review is still awaiting, the runtime lost
// track of a pending request. Say so instead of exiting 0 with no output.
let finished = false;
process.on("beforeExit", () => {
	if (!finished) die("the run stopped before finishing (event loop drained while waiting on a model request); rerun it");
});

main(process.argv.slice(2)).then(
	(code) => {
		finished = true;
		process.exit(code);
	},
	(err) => {
		finished = true;
		die(err instanceof Error ? err.message : String(err), err instanceof DeadlineExpiredError ? EXIT_TIMED_OUT : 1);
	},
);
