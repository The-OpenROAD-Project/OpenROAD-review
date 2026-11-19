/**
 * User configuration: `~/.or-review/config.json`, overridden by environment
 * variables, overridden by flags.
 */
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import type { ModelChoice } from "../core/agent.ts";
import { OR_REVIEW_HOME } from "../core/agent.ts";
import type { ModelConfig } from "../core/review.ts";

export const CONFIG_PATH = join(OR_REVIEW_HOME, "config.json");
export const REPO_ROOT = resolve(import.meta.dir, "../..");

/** One model for every stage until the benchmark says a cheaper split holds up. */
export const DEFAULT_MODEL: ModelChoice = { model: "google/gemini-4-argon", thinking: "high" };

export interface Config {
	repoPath: string | undefined;
	profile: string;
	concurrency: number;
	models: ModelConfig;
	runsDir: string;
}

interface FileConfig {
	repo_path?: string;
	profile?: string;
	concurrency?: number;
	runs_dir?: string;
	models?: { default?: Partial<ModelChoice>; stages?: Record<string, Partial<ModelChoice>> };
}

function choice(base: ModelChoice, over?: Partial<ModelChoice>): ModelChoice {
	return { model: over?.model ?? base.model, thinking: over?.thinking ?? base.thinking };
}

export function loadConfig(flags: { repoPath?: string; profile?: string; model?: string; concurrency?: number }): Config {
	const file: FileConfig = existsSync(CONFIG_PATH) ? JSON.parse(readFileSync(CONFIG_PATH, "utf8")) : {};
	const envModel = process.env.OR_REVIEW_MODEL;
	const overrideModel = flags.model ?? envModel;
	let def = choice(DEFAULT_MODEL, file.models?.default);
	if (overrideModel) def = { ...def, model: overrideModel };
	const stages: ModelConfig["stages"] = {};
	// A model given on the command line or in the environment applies to every stage.
	if (!overrideModel)
		for (const [k, v] of Object.entries(file.models?.stages ?? {})) stages[k as keyof typeof stages] = choice(def, v);
	return {
		repoPath: flags.repoPath ?? process.env.OR_REVIEW_REPO_PATH ?? file.repo_path,
		profile: flags.profile ?? file.profile ?? "openroad",
		concurrency: flags.concurrency ?? file.concurrency ?? 4,
		models: { default: def, stages },
		runsDir: file.runs_dir ?? join(OR_REVIEW_HOME, "runs"),
	};
}

/** A profile name (bundled under profiles/) or a path to a profile directory. */
export function profileDir(nameOrPath: string): string {
	if (isAbsolute(nameOrPath) || nameOrPath.includes("/") || nameOrPath.includes("\\")) return resolve(nameOrPath);
	return join(REPO_ROOT, "profiles", nameOrPath);
}
