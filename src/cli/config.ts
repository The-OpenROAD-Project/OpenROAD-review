/**
 * User configuration: `~/.openroad-review/config.json`, overridden by environment
 * variables, overridden by flags.
 */
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { type ModelChoice, OPENROAD_REVIEW_HOME, SERVICE_TIERS } from "../core/agent.ts";
import type { ModelConfig } from "../core/review.ts";
import type { EngineName } from "../core/schema.ts";

export const CONFIG_PATH = join(OPENROAD_REVIEW_HOME, "config.json");
export const REPO_ROOT = resolve(import.meta.dir, "../..");

export const DEFAULT_MODEL: ModelChoice = { model: "google/gemini-4-neon", thinking: "high" };

export interface Config {
	repoPath: string | undefined;
	profile: string | undefined;
	engine: EngineName;
	models: ModelConfig;
	runsDir: string;
}

interface FileConfig {
	repo_path?: string;
	profile?: string;
	engine?: EngineName;
	runs_dir?: string;
	models?: { default?: Partial<ModelChoice>; stages?: Record<string, Partial<ModelChoice>> };
}

function choice(base: ModelChoice, over?: Partial<ModelChoice>): ModelChoice {
	return {
		model: over?.model ?? base.model,
		thinking: over?.thinking ?? base.thinking,
		serviceTier: over?.serviceTier ?? base.serviceTier,
	};
}

export function loadConfig(flags: {
	repoPath?: string;
	profile?: string;
	engine?: string;
	model?: string;
	thinking?: string;
	serviceTier?: string;
}): Config {
	const file: FileConfig = existsSync(CONFIG_PATH) ? JSON.parse(readFileSync(CONFIG_PATH, "utf8")) : {};
	const envModel = process.env.OPENROAD_REVIEW_MODEL;
	const overrideModel = flags.model ?? envModel;
	let def = choice(DEFAULT_MODEL, file.models?.default);
	if (overrideModel) def = { ...def, model: overrideModel };
	if (flags.thinking) {
		if (!["off", "low", "medium", "high"].includes(flags.thinking)) {
			throw new Error(`--thinking must be off, low, medium, or high, got ${flags.thinking}`);
		}
		def = { ...def, thinking: flags.thinking as ModelChoice["thinking"] };
	}
	if (flags.serviceTier) {
		const serviceTier = SERVICE_TIERS.find((t) => t === flags.serviceTier);
		if (!serviceTier) throw new Error(`--service-tier must be ${SERVICE_TIERS.join(" or ")}, got ${flags.serviceTier}`);
		def = { ...def, serviceTier };
	}
	const stages: ModelConfig["stages"] = {};
	if (!overrideModel && !flags.thinking) {
		for (const [k, v] of Object.entries(file.models?.stages ?? {})) {
			if (k === "review" || k === "judge") stages[k] = choice(def, flags.serviceTier ? { ...v, serviceTier: def.serviceTier } : v);
		}
	}
	const rawEngine = flags.engine ?? file.engine ?? "pi";
	if (rawEngine !== "pi" && rawEngine !== "agy") {
		throw new Error(`--engine must be pi or agy, got ${rawEngine}`);
	}
	return {
		repoPath: flags.repoPath ?? process.env.OPENROAD_REVIEW_REPO_PATH ?? file.repo_path,
		profile: flags.profile ?? file.profile,
		engine: rawEngine,
		models: { default: def, stages },
		runsDir: file.runs_dir ?? join(OPENROAD_REVIEW_HOME, "runs"),
	};
}

/** The path to a profile directory, resolved against the working directory. */
export function profileDir(path: string): string {
	return resolve(path);
}
