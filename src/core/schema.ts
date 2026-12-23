/**
 * The data contracts of a review run. The solo reviewer reports through a
 * `submit` tool whose parameters are `SoloOutput`, validated before returning.
 * `RunResult` is what `review()` returns and what `findings.json` holds.
 */
import { type Static, Type } from "typebox";

/** A place in the code, at the head revision unless `side` says base. */
export const Location = Type.Object({
	file: Type.String({ description: "Repo-relative path, e.g. src/resizer.cc" }),
	line: Type.Integer({ minimum: 1, description: "1-based line number" }),
	end_line: Type.Optional(Type.Integer({ minimum: 1 })),
	side: Type.Optional(
		Type.Union([Type.Literal("head"), Type.Literal("base")], {
			description: "Which revision the line refers to. Default head.",
		}),
	),
	code_snippet: Type.String({
		description: "The exact lines quoted from that revision that prove the point.",
	}),
});
export type Location = Static<typeof Location>;

export const Severity = Type.Union([
	Type.Literal("critical"),
	Type.Literal("high"),
	Type.Literal("medium"),
	Type.Literal("low"),
]);
export type Severity = Static<typeof Severity>;

/** A verified bug or open question reported to the reviewer. */
export const Finding = Type.Object({
	id: Type.String(),
	title: Type.String(),
	severity: Severity,
	kind: Type.Union([Type.Literal("bug"), Type.Literal("question")], {
		description: "bug: proven. question: real risk the reviewer should ask the author about.",
	}),
	trigger: Type.String(),
	consequence: Type.String(),
	proof: Type.String({ description: "The verified argument, citing locations." }),
	locations: Type.Array(Location, { minItems: 1 }),
	suggestion: Type.Optional(
		Type.String({
			description:
				"Optional exact replacement text for the head-side lines of the first location (line through end_line, inclusive), with original indentation. Only when the fix is small, local and certain; omit otherwise.",
		}),
	),
});
export type Finding = Static<typeof Finding>;

export const HygieneItem = Type.Object({
	check: Type.String({ description: "Id of the hygiene check: one from the profile, or `embedded-instructions`." }),
	status: Type.Union([Type.Literal("ok"), Type.Literal("flag"), Type.Literal("n/a")]),
	note: Type.String(),
	file: Type.Optional(Type.String()),
	line: Type.Optional(Type.Integer({ minimum: 1 })),
});
export type HygieneItem = Static<typeof HygieneItem>;

/** What was reviewed. */
export const Target = Type.Object({
	kind: Type.Union([Type.Literal("pr"), Type.Literal("commit"), Type.Literal("range")]),
	repo: Type.String({ description: "owner/name of the upstream repo, or local repo name" }),
	pr: Type.Optional(Type.Integer()),
	title: Type.Optional(Type.String()),
	url: Type.Optional(Type.String()),
	base: Type.String({ description: "Base commit sha the diff is taken from" }),
	head: Type.String({ description: "Head commit sha" }),
	files: Type.Array(Type.String()),
	additions: Type.Integer(),
	deletions: Type.Integer(),
});
export type Target = Static<typeof Target>;

export const StageUsage = Type.Object({
	stage: Type.String(),
	model: Type.String(),
	input_tokens: Type.Integer(),
	/** Output tokens including thinking, the way the API bills them. */
	output_tokens: Type.Integer(),
	/** The thinking share of output_tokens, when the engine reports it. */
	thinking_tokens: Type.Integer(),
	cache_read_tokens: Type.Integer(),
	/** Cost at the model's API list price, computed from the token counts the same way for every engine. */
	cost_usd: Type.Number(),
	tool_calls: Type.Integer(),
	/** Tool calls by tool name. */
	tools: Type.Record(Type.String(), Type.Integer()),
	seconds: Type.Number(),
	/** Finished model calls by the service tier Google says it used. Set only when the run asked for a tier. */
	service_tiers: Type.Optional(Type.Record(Type.String(), Type.Integer())),
	error: Type.Optional(Type.String()),
});
export type StageUsage = Static<typeof StageUsage>;

export const SoloOutput = Type.Object({
	findings: Type.Array(Type.Omit(Finding, ["id"])),
	hygiene: Type.Optional(Type.Array(HygieneItem)),
});
export type SoloOutput = Static<typeof SoloOutput>;

export const EngineName = Type.Union([Type.Literal("pi"), Type.Literal("agy")]);
export type EngineName = Static<typeof EngineName>;

export const ToolsMode = Type.Union([Type.Literal("read-only"), Type.Literal("local-exec")]);
export type ToolsMode = Static<typeof ToolsMode>;

export const RunResult = Type.Object({
	schema_version: Type.Literal(2),
	tool_version: Type.String(),
	engine: EngineName,
	tools_mode: ToolsMode,
	profile: Type.Optional(Type.String()),
	profile_fingerprint: Type.String({ description: "Hash of prompts (and profile, if any), so benchmark runs are comparable." }),
	discovered_docs: Type.Array(Type.String()),
	discovered_skills: Type.Array(Type.String()),
	started_at: Type.String(),
	finished_at: Type.String(),
	target: Target,
	findings: Type.Array(Finding),
	hygiene: Type.Array(HygieneItem),
	usage: Type.Array(StageUsage),
	totals: Type.Object({
		input_tokens: Type.Integer(),
		output_tokens: Type.Integer(),
		cost_usd: Type.Number(),
		seconds: Type.Number(),
	}),
});
export type RunResult = Static<typeof RunResult>;
