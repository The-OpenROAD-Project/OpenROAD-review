#!/usr/bin/env bun
/** The `or-review` command. */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { runBench } from "../bench/bench.ts";
import { compareRuns } from "../bench/compare.ts";
import { OR_REVIEW_HOME, resolveModel } from "../core/agent.ts";
import { agyModelId } from "../core/agy.ts";
import { loadProfile } from "../core/profile.ts";
import { review, TOOL_VERSION } from "../core/review.ts";
import { gitRaw } from "../source/git.ts";
import { parsePrArg, parseRange, resolveTarget, type TargetSpec } from "../source/target.ts";
import { CONFIG_PATH, loadConfig, profileDir, REPO_ROOT } from "./config.ts";
import { renderSummary } from "./render.ts";
import { runDirFor, writeRun } from "./runs.ts";

const HELP = `or-review ${TOOL_VERSION}: multi-agent AI review of an OpenROAD change. Writes a draft; never posts.

Usage:
  or-review <pr-number | pr-url>       review a pull request of the profile's repo
  or-review --commit <sha>             review one commit
  or-review --range <base>..<head>     review a range (e.g. your branch before opening a PR)
  or-review bench [--only id,id]       run the benchmark and report recall
                  [--resume <run-dir>] continue an interrupted run in its directory
  or-review bench-compare <dir>...     compare benchmark runs: recall, tokens, tools, time, cost
  or-review doctor                     check the setup
  or-review config                     print the resolved configuration

Options:
  --repo-path <dir>    local clone of the repo (or OR_REVIEW_REPO_PATH, or repo_path in config)
  --profile <name|dir> review profile (default openroad)
  --model <p/id>       one model for every stage, e.g. google/gemini-4-neon (or OR_REVIEW_MODEL)
  --concurrency <n>    agent sessions in flight (default 4)
  --engine pi|agy      harness that runs the stages (default pi; agy = Antigravity CLI)
  --mode pipeline|solo the full pipeline, or one reviewer in one session (default pipeline)
  --cases <file>       benchmark cases (default bench/<profile>/cases.json)
  --json               print findings.json to stdout instead of the summary

Config: ${CONFIG_PATH}
Keys:   GEMINI_API_KEY (default models), ANTHROPIC_API_KEY or OPENAI_API_KEY for other providers.`;

function log(s: string) {
	process.stderr.write(`${s}\n`);
}

function die(msg: string): never {
	log(`error: ${msg}`);
	process.exit(1);
}

async function doctor(cfg: ReturnType<typeof loadConfig>): Promise<number> {
	let bad = 0;
	const check = (ok: boolean, label: string, fix?: string) => {
		log(`${ok ? "ok  " : "FAIL"} ${label}${!ok && fix ? `\n     → ${fix}` : ""}`);
		if (!ok) bad++;
	};
	check((await gitRaw(".", ["--version"])).code === 0, "git on PATH", "install git");
	const gh = Bun.spawnSync(["gh", "auth", "status"], { stdout: "ignore", stderr: "ignore" });
	check(gh.exitCode === 0, "gh installed and signed in (needed for PR numbers)", "install gh and run `gh auth login`");
	let profile;
	try {
		profile = loadProfile(profileDir(cfg.profile));
		check(true, `profile ${profile.name}@${profile.fingerprint}: ${profile.lanes.length} lanes, ${profile.maintainers.length} module notes, ${profile.hygieneChecks.length} hygiene checks`);
	} catch (e) {
		check(false, `profile ${cfg.profile}`, (e as Error).message);
	}
	const repoOk = !!cfg.repoPath && existsSync(join(cfg.repoPath, ".git"));
	check(repoOk, `repo clone: ${cfg.repoPath ?? "(not set)"}`, `set repo_path in ${CONFIG_PATH} or OR_REVIEW_REPO_PATH`);
	if (repoOk && profile) {
		const remote = await gitRaw(cfg.repoPath!, ["ls-remote", "--exit-code", profile.remoteUrl, `refs/heads/${profile.defaultBranch}`]);
		check(remote.code === 0, `upstream reachable: ${profile.remoteUrl}`, remote.stderr.trim());
	}
	const models = [cfg.models.default, ...Object.values(cfg.models.stages ?? {})];
	for (const m of new Set(models.map((x) => x.model))) {
		try {
			const { rt, model } = await resolveModel(m);
			const available = (await rt.getAvailable(model.provider)).some((x) => x.id === model.id);
			check(available, `model ${m}`, `no API key for ${model.provider}: set ${model.provider === "google" ? "GEMINI_API_KEY" : `the ${model.provider} API key`}`);
		} catch (e) {
			check(false, `model ${m}`, (e as Error).message);
		}
	}
	// agy is optional: only `--engine agy` needs it.
	const agy = Bun.spawnSync(["agy", "--version"], { stdout: "pipe", stderr: "ignore" });
	if (agy.exitCode === 0) {
		const id = agyModelId(cfg.models.default.model, cfg.models.default.thinking);
		const models = Bun.spawnSync(["agy", "models"], { stdout: "pipe", stderr: "ignore" }).stdout.toString();
		log(`${models.includes(id) ? "ok  " : "warn"} agy ${agy.stdout.toString().trim()} for --engine agy${models.includes(id) ? `, has ${id}` : `: ${id} not listed (try \`agy update\`)`}`);
	} else log("info agy not installed (only needed for --engine agy)");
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
			profile: { type: "string" },
			model: { type: "string" },
			concurrency: { type: "string" },
			cases: { type: "string" },
			only: { type: "string" },
			resume: { type: "string" },
			engine: { type: "string" },
			mode: { type: "string" },
			json: { type: "boolean" },
			help: { type: "boolean", short: "h" },
			version: { type: "boolean" },
		},
	});
	if (values.help) return log(HELP), 0;
	if (values.version) return log(TOOL_VERSION), 0;
	const cfg = loadConfig({
		repoPath: values["repo-path"],
		profile: values.profile,
		model: values.model,
		concurrency: values.concurrency ? Number(values.concurrency) : undefined,
	});
	const command = positionals[0];

	if (command === "doctor") return doctor(cfg);
	if (command === "bench-compare") {
		const dirs = positionals.slice(1);
		if (dirs.length === 0) die("bench-compare needs one or more benchmark run directories");
		const md = compareRuns(dirs);
		const outDir = join(OR_REVIEW_HOME, "bench");
		mkdirSync(outDir, { recursive: true });
		const out = join(outDir, `compare-${new Date().toISOString().replace(/[-:]/g, "").replace(/\..*$/, "")}.md`);
		writeFileSync(out, md);
		console.log(md);
		log(`Written to ${out}`);
		return 0;
	}
	const engine = values.engine ?? "pi";
	const mode = values.mode ?? "pipeline";
	if (engine !== "pi" && engine !== "agy") die(`--engine must be pi or agy, got ${engine}`);
	if (mode !== "pipeline" && mode !== "solo") die(`--mode must be pipeline or solo, got ${mode}`);
	if (command === "config") {
		console.log(JSON.stringify({ config_file: CONFIG_PATH, home: OR_REVIEW_HOME, ...cfg }, null, 2));
		return 0;
	}
	if (!cfg.repoPath) die(`no repo clone configured; pass --repo-path or set repo_path in ${CONFIG_PATH}`);
	const profile = loadProfile(profileDir(cfg.profile));

	if (command === "bench") {
		const casesPath = values.cases ?? join(REPO_ROOT, "bench", profile.name, "cases.json");
		const { dir, results } = await runBench({
			casesPath,
			resumeDir: values.resume,
			only: values.only?.split(","),
			repoPath: cfg.repoPath,
			profile,
			models: cfg.models,
			concurrency: cfg.concurrency,
			engine,
			mode,
			outRoot: join(OR_REVIEW_HOME, "bench"),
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

	log(`Resolving ${spec.kind}…`);
	const target = await resolveTarget(spec, { repoPath: cfg.repoPath, repo: profile.repo, remoteUrl: profile.remoteUrl });
	log(`Reviewing ${target.base.slice(0, 12)}..${target.head.slice(0, 12)}: ${target.files.length} files, +${target.additions} −${target.deletions}; model ${cfg.models.default.model}, ${engine} ${mode}`);
	const output = await review({
		target,
		repoPath: cfg.repoPath,
		profile,
		models: cfg.models,
		concurrency: cfg.concurrency,
		engine,
		mode,
		onEvent: (e) => {
			if (e.type === "start") log(`  … ${e.stage}`);
			if (e.type === "end")
				log(`  ${e.usage.error ? "✗" : "✓"} ${e.stage} (${e.usage.seconds}s, ${e.usage.tool_calls} tool calls, $${e.usage.cost_usd.toFixed(2)})${e.usage.error ? `: ${e.usage.error}` : ""}`);
		},
	});
	const dir = runDirFor(cfg.runsDir, output.result.target, output.result.started_at);
	writeRun(dir, output);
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
		die(err instanceof Error ? err.message : String(err));
	},
);
