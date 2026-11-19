/**
 * The data contracts of a review run. Each stage reports through a `submit`
 * tool whose parameters are one of these schemas, so the model's output is
 * validated before the pipeline reads it. `RunResult` is what `review()`
 * returns and what `findings.json` holds.
 */
import { type Static, Type } from "typebox";

/** A place in the code, at the head revision unless `side` says base. */
export const Location = Type.Object({
	file: Type.String({ description: "Repo-relative path, e.g. openroad/rsz/src/Resizer.cc" }),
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

/** A suspected bug raised by an analysis lane. */
export const Concern = Type.Object({
	title: Type.String({ description: "One line: what goes wrong." }),
	severity: Severity,
	trigger: Type.String({
		description: "The concrete input, state or call path that makes it go wrong.",
	}),
	consequence: Type.String({ description: "What the user sees: crash, wrong result, nondeterminism…" }),
	reasoning: Type.String({ description: "Why the code does this, step by step." }),
	locations: Type.Array(Location, { minItems: 1 }),
});
export type Concern = Static<typeof Concern>;

/** A candidate bug a lane looked at and ruled out, with the code that rules it out. */
export const Dismissal = Type.Object({
	title: Type.String(),
	why_suspicious: Type.String({ description: "What made it look like a bug." }),
	why_dismissed: Type.String({ description: "The argument that it is not a bug." }),
	proof_is_local: Type.Boolean({
		description:
			"True only if the cited code alone (same function or a guard you quoted) proves it. False if the argument relies on callers, callees or invariants you did not quote.",
	}),
	locations: Type.Array(Location, { minItems: 1 }),
});
export type Dismissal = Static<typeof Dismissal>;

export const LaneOutput = Type.Object({
	concerns: Type.Array(Concern),
	dismissed: Type.Array(Dismissal),
	notes: Type.Optional(Type.String({ description: "Anything the verifier should know; no findings here." })),
});
export type LaneOutput = Static<typeof LaneOutput>;

export const PlanOutput = Type.Object({
	lanes: Type.Array(Type.String(), { description: "Ids of the specialist lanes that apply to this diff." }),
	focus: Type.String({ description: "Two or three sentences: what the change does and where the risk is." }),
});
export type PlanOutput = Static<typeof PlanOutput>;

/** A concern that survived verification, as reported to the reviewer. */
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
	lanes: Type.Array(Type.String(), { description: "Lanes that raised it." }),
	beat_dismissals: Type.Array(Type.String(), {
		description: "Dismissals of this same issue that verification overruled, with why.",
	}),
});
export type Finding = Static<typeof Finding>;

/** The lead verifier's triage of every concern and dismissal. Items are referenced by id (C1, D1…). */
export const VerifyOutput = Type.Object({
	findings: Type.Array(
		Type.Object({
			from: Type.Array(Type.String(), { description: "Concern/dismissal ids merged into this finding." }),
			finding: Type.Omit(Finding, ["id", "lanes", "beat_dismissals"]),
			overruled_dismissals: Type.Array(Type.String()),
		}),
	),
	dropped: Type.Array(
		Type.Object({
			from: Type.Array(Type.String()),
			reason: Type.String({ description: "The local code proof that settles it as not a bug." }),
		}),
	),
	inconclusive: Type.Array(
		Type.Object({
			from: Type.Array(Type.String()),
			question: Type.String({ description: "The single question a deep check must answer." }),
			signal_reason: Type.Union([
				Type.Literal("contested"),
				Type.Literal("speculative_dismissal"),
				Type.Literal("unproven_concern"),
				Type.Literal("other"),
			]),
		}),
	),
});
export type VerifyOutput = Static<typeof VerifyOutput>;

export const DeepCheckOutput = Type.Object({
	verdict: Type.Union([Type.Literal("bug"), Type.Literal("question"), Type.Literal("not_a_bug")]),
	finding: Type.Optional(Type.Omit(Finding, ["id", "lanes", "beat_dismissals"])),
	reason: Type.String({ description: "The code proof across every call site you checked." }),
	call_sites_checked: Type.Array(Type.String()),
});
export type DeepCheckOutput = Static<typeof DeepCheckOutput>;

export const HygieneItem = Type.Object({
	check: Type.String({ description: "Id of the hygiene check, from the profile." }),
	status: Type.Union([Type.Literal("ok"), Type.Literal("flag"), Type.Literal("n/a")]),
	note: Type.String(),
	file: Type.Optional(Type.String()),
	line: Type.Optional(Type.Integer({ minimum: 1 })),
});
export type HygieneItem = Static<typeof HygieneItem>;

export const HygieneOutput = Type.Object({ items: Type.Array(HygieneItem) });
export type HygieneOutput = Static<typeof HygieneOutput>;

/** What was reviewed. */
export const Target = Type.Object({
	kind: Type.Union([Type.Literal("pr"), Type.Literal("commit"), Type.Literal("range")]),
	repo: Type.String({ description: "owner/name of the upstream repo" }),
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
	error: Type.Optional(Type.String()),
});
export type StageUsage = Static<typeof StageUsage>;

export const SoloOutput = Type.Object({
	findings: Type.Array(Type.Omit(Finding, ["id", "lanes", "beat_dismissals"])),
	hygiene: Type.Array(HygieneItem),
});
export type SoloOutput = Static<typeof SoloOutput>;

export const RunResult = Type.Object({
	schema_version: Type.Literal(1),
	tool_version: Type.String(),
	/** The agent harness that ran the stages, and whether it ran the pipeline or one solo reviewer. */
	engine: Type.Union([Type.Literal("pi"), Type.Literal("agy")]),
	mode: Type.Union([Type.Literal("pipeline"), Type.Literal("solo")]),
	profile: Type.String(),
	profile_fingerprint: Type.String({ description: "Hash of every profile file, so benchmark runs are comparable." }),
	started_at: Type.String(),
	finished_at: Type.String(),
	target: Target,
	plan: PlanOutput,
	lanes_run: Type.Array(Type.String()),
	findings: Type.Array(Finding),
	hygiene: Type.Array(HygieneItem),
	dropped: Type.Array(Type.Object({ from: Type.Array(Type.String()), title: Type.String(), reason: Type.String() })),
	usage: Type.Array(StageUsage),
	totals: Type.Object({
		input_tokens: Type.Integer(),
		output_tokens: Type.Integer(),
		cost_usd: Type.Number(),
		seconds: Type.Number(),
	}),
});
export type RunResult = Static<typeof RunResult>;
