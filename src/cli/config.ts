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
export const DEFAULT_REVIEW_MODELS: readonly string[] = [
	"google/gemini-4-neon",
	"google/gemini-helium",
	"google/gemini-4-hydrogen",
];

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
	models?: {
		default?: Partial<ModelChoice>;
		reviews?: Partial<ModelChoice>[];
		stages?: Record<string, Partial<ModelChoice>>;
	};
}

function choice(base: ModelChoice, over?: Partial<ModelChoice>): ModelChoice {
	return {
		model: over?.model ?? base.model,
		thinking: over?.thinking ?? base.thinking,
		serviceTier: over?.serviceTier ?? base.serviceTier,
	};
}

function parseModelList(raw: string): string[] {
	const items = raw.split(",").map((s) => s.trim());
	if (items.length === 0 || items.some((s) => s.length === 0)) {
		throw new Error(`--model must be a model reference or comma-separated list, got ${JSON.stringify(raw)}`);
	}
	return items;
}

export function loadConfig(flags: {
	repoPath?: string;
	profile?: string;
	engine?: string;
	model?: string;
	thinking?: string;
	serviceTier?: string;
}): Config {
	const home = process.env.OPENROAD_REVIEW_HOME || OPENROAD_REVIEW_HOME;
	const configPath = process.env.OPENROAD_REVIEW_HOME ? join(home, "config.json") : CONFIG_PATH;
	const file: FileConfig = existsSync(configPath) ? JSON.parse(readFileSync(configPath, "utf8")) : {};
	const envModel = process.env.OPENROAD_REVIEW_MODEL?.trim();
	const flagModel = flags.model?.trim();
	const overrideModel = flagModel || envModel || undefined;
	const overrideList = overrideModel !== undefined ? parseModelList(overrideModel) : undefined;
	let def = choice(DEFAULT_MODEL, file.models?.default);
	if (overrideList) def = { ...def, model: overrideList[0]! };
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
	if (!overrideList && !flags.thinking) {
		for (const [k, v] of Object.entries(file.models?.stages ?? {})) {
			if (k === "review" || k === "judge") stages[k] = choice(def, flags.serviceTier ? { ...v, serviceTier: def.serviceTier } : v);
		}
	}
	const rawEngine = flags.engine ?? file.engine ?? "pi";
	if (rawEngine !== "pi" && rawEngine !== "agy") {
		throw new Error(`--engine must be pi or agy, got ${rawEngine}`);
	}
	let reviews: ModelChoice[] | undefined;
	if (overrideList) {
		reviews = overrideList.map((model) => ({ ...def, model }));
	} else if (rawEngine === "pi" && file.models?.reviews?.length) {
		reviews = file.models.reviews.map((over) =>
			choice(def, {
				...over,
				...(flags.thinking ? { thinking: def.thinking } : {}),
				...(flags.serviceTier ? { serviceTier: def.serviceTier } : {}),
			}),
		);
	} else if (rawEngine === "pi" && !file.models?.default?.model && !file.models?.stages?.review) {
		reviews = DEFAULT_REVIEW_MODELS.map((model) => ({ ...def, model }));
	}
	return {
		repoPath: flags.repoPath ?? process.env.OPENROAD_REVIEW_REPO_PATH ?? file.repo_path,
		profile: flags.profile ?? file.profile,
		engine: rawEngine,
		models: { default: def, ...(reviews ? { reviews } : {}), stages },
		runsDir: file.runs_dir ?? join(home, "runs"),
	};
}

/** The path to a profile directory, resolved against the working directory. */
export function profileDir(path: string): string {
	return resolve(path);
}
