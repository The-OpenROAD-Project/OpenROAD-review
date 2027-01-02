/**
 * The data contracts of a review run. The solo reviewer reports through a
 * `submit` tool whose parameters are `SoloOutputBase` by default (or
 * `SoloOutput` when candidate PR labels are configured), validated before
 * returning. `RunResult` is what `review()` returns and what `findings.json`
 * holds.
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
	model: Type.Optional(Type.String({ description: "Model that produced this finding in multi-model runs." })),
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
	/** Billed model calls by the service tier Google says it used. Set only when the run asked for a tier. */
	service_tiers: Type.Optional(Type.Record(Type.String(), Type.Integer())),
	error: Type.Optional(Type.String()),
});
export type StageUsage = Static<typeof StageUsage>;

/** A place in the change a human reviewer should look at, and why. */
export const ReviewFocus = Type.Object({
	file: Type.String({ description: "Repo-relative path at head." }),
	line: Type.Optional(Type.Integer({ minimum: 1, description: "1-based first line at head, when the concern is local." })),
	end_line: Type.Optional(Type.Integer({ minimum: 1 })),
	why: Type.String({
		description: "One sentence: what the reviewer should check here that the automated review could not settle.",
	}),
});
export type ReviewFocus = Static<typeof ReviewFocus>;

/**
 * The reviewer's advisory call on whether the change could merge without a
 * human reviewer. Recorded so its judgement can be compared, over time, with
 * what maintainers decided. It never becomes an approval.
 */
export const MergeAssessment = Type.Object({
	verdict: Type.Union([Type.Literal("auto-merge"), Type.Literal("human-review")], {
		description: "auto-merge: safe to merge on CI passing alone. human-review: a maintainer should review it.",
	}),
	risk: Type.Union([Type.Literal("low"), Type.Literal("medium"), Type.Literal("high")], {
		description: "Risk the change breaks or silently changes behavior that tests would not catch.",
	}),
	rationale: Type.String({
		description: "Two to four sentences: what kind of change this is, what it can affect, and why that verdict.",
	}),
	focus: Type.Optional(
		Type.Array(ReviewFocus, {
			description:
				"For human-review: the places a maintainer should spend attention on, most important first. Omit for auto-merge.",
		}),
	),
	lower_priority: Type.Optional(
		Type.String({
			description:
				"For human-review: one or two sentences naming the parts of the change that need only a skim (tests, goldens, mechanical edits) and why.",
		}),
	),
});
export type MergeAssessment = Static<typeof MergeAssessment>;

export const SoloOutputBase = Type.Object({
	merge_assessment: MergeAssessment,
	findings: Type.Array(Type.Omit(Finding, ["id", "model"])),
	hygiene: Type.Optional(Type.Array(HygieneItem)),
});
export type SoloOutputBase = Static<typeof SoloOutputBase>;

export const SoloOutput = Type.Object({
	...SoloOutputBase.properties,
	labels: Type.Optional(
		Type.Array(Type.String(), {
			description:
				"Optional extra PR labels chosen strictly from the configured candidate label list. Omit or return [] when none apply.",
		}),
	),
});
export type SoloOutput = Static<typeof SoloOutput>;

export const ModelReview = Type.Object({
	stage: Type.String(),
	model: Type.String(),
	stopped_early: Type.Optional(Type.Boolean()),
	timed_out: Type.Optional(Type.Boolean()),
	merge_assessment: Type.Optional(MergeAssessment),
	findings: Type.Array(Finding),
	hygiene: Type.Array(HygieneItem),
	labels: Type.Optional(Type.Array(Type.String())),
	error: Type.Optional(Type.String()),
});
export type ModelReview = Static<typeof ModelReview>;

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
	stopped_early: Type.Optional(
		Type.Boolean({
			description: "The reviewer was told to stop before it had finished, so the findings can be incomplete. Absent when it finished.",
		}),
	),
	target: Target,
	/** Absent when the review stage did not submit a result. */
	merge_assessment: Type.Optional(MergeAssessment),
	findings: Type.Array(Finding),
	hygiene: Type.Array(HygieneItem),
	/** Labels chosen from the configured allowlist; absent when labeling was not configured. */
	labels: Type.Optional(Type.Array(Type.String())),
	/** Per-model review outputs when multiple parallel review agents ran. */
	reviews: Type.Optional(Type.Array(ModelReview)),
	usage: Type.Array(StageUsage),
	totals: Type.Object({
		input_tokens: Type.Integer(),
		output_tokens: Type.Integer(),
		cost_usd: Type.Number(),
		seconds: Type.Number(),
	}),
});
export type RunResult = Static<typeof RunResult>;

/** What every rendering of a result with `stopped_early` tells the reader. */
export const STOPPED_EARLY_NOTICE =
	"This review reached its time limit before it finished, so it can be incomplete. It has only what was verified by then.";
/** Replaces the clean result, because an unfinished review that found nothing is not one. */
export const STOPPED_EARLY_NO_FINDINGS = "No correctness findings before the review stopped.";

/** GitHub's `#L10-L20` anchor and the matching `:10-20` suffix for a focus item. */
function focusLines(f: ReviewFocus): { suffix: string; anchor: string } {
	if (!f.line) return { suffix: "", anchor: "" };
	const end = f.end_line && f.end_line > f.line ? f.end_line : undefined;
	return { suffix: `:${f.line}${end ? `-${end}` : ""}`, anchor: `#L${f.line}${end ? `-L${end}` : ""}` };
}

/**
 * A repo path as URL path segments. Parentheses are encoded so it cannot end a
 * markdown link, and empty or dot segments are dropped so it cannot leave the
 * blob URL it is appended to.
 */
function urlPath(file: string): string {
	return file
		.split("/")
		.filter((s) => s !== "" && s !== "." && s !== "..")
		.map((s) => encodeURIComponent(s).replace(/[()]/g, (c) => (c === "(" ? "%28" : "%29")))
		.join("/");
}

/**
 * The merge assessment as markdown, plus a hidden marker that a later script
 * can parse to compare the call with what maintainers did. With `blobUrl`
 * (e.g. https://github.com/o/r/blob/<sha>), focus locations become links.
 * `code` renders a location as an inline code span; the caller that posts the
 * result passes one that is safe for any text.
 */
export function formatMergeAssessment(
	a: MergeAssessment | undefined,
	opts: { blobUrl?: string; code?: (s: string) => string; model?: string } = {},
): string {
	const modelTag = opts.model ? ` model=${opts.model}` : "";
	if (!a) {
		return [
			"**Merge assessment: human-review** (no assessment: the review did not complete)",
			"",
			`<!-- openroad-review:merge-assessment${modelTag} verdict=none risk=none -->`,
		].join("\n");
	}
	const code = opts.code ?? ((s: string) => `\`${s}\``);
	const out = [`**Merge assessment: ${a.verdict}** (risk: ${a.risk})`, "", a.rationale.trim(), ""];
	if (a.focus?.length) {
		out.push("**Where to focus:**", "");
		a.focus.forEach((f, i) => {
			const { suffix, anchor } = focusLines(f);
			const label = code(`${f.file}${suffix}`);
			const where = opts.blobUrl ? `[${label}](${opts.blobUrl}/${urlPath(f.file)}${anchor})` : label;
			out.push(`${i + 1}. ${where}: ${f.why.trim()}`);
		});
		out.push("");
	}
	if (a.lower_priority?.trim()) out.push(`**Lower priority:** ${a.lower_priority.trim()}`, "");
	out.push(`<!-- openroad-review:merge-assessment${modelTag} verdict=${a.verdict} risk=${a.risk} -->`);
	return out.join("\n");
}

const MODEL_DISPLAY_NAMES: Record<string, string> = {
	"google/gemini-4-neon": "Gemini 4 Neon",
	"google/gemini-helium": "Gemini Helium",
	"google/gemini-4-hydrogen": "Gemini 4 Hydrogen",
	"google-vertex/gemini-4-neon": "Gemini 4 Neon",
	"google-vertex/gemini-helium": "Gemini Helium",
	"google-vertex/gemini-4-hydrogen": "Gemini 4 Hydrogen",
};

/** Strips the provider prefix from a `provider/model-id` reference. */
export function shortModelId(model: string): string {
	const slash = model.indexOf("/");
	return slash >= 0 ? model.slice(slash + 1) : model;
}

/** Human-readable display label for a model reference (without parenthesized raw ID). */
export function modelDisplayName(model: string): string {
	return MODEL_DISPLAY_NAMES[model] ?? MODEL_DISPLAY_NAMES[`google/${shortModelId(model)}`] ?? shortModelId(model);
}

/** The configured primary model review (always index 0; never promotes secondaries on primary failure). */
export function primaryModelReview(reviews: readonly ModelReview[]): ModelReview {
	return reviews[0]!;
}

/** Resolves the top-level assessment so visible text and markers match the aggregate verdict and risk. */
export function effectivePrimaryAssessment(
	primary: ModelReview,
	aggregate: MergeAssessment | undefined,
): MergeAssessment | undefined {
	if (!primary.merge_assessment) return aggregate;
	if (!aggregate) return primary.merge_assessment;
	if (aggregate.verdict === primary.merge_assessment.verdict && aggregate.risk === primary.merge_assessment.risk) {
		return primary.merge_assessment;
	}
	const escalated = aggregate.verdict !== primary.merge_assessment.verdict ? "verdict" : "risk";
	return {
		verdict: aggregate.verdict,
		risk: aggregate.risk,
		rationale: `Combined ${escalated} escalated to ${aggregate.verdict} (risk: ${aggregate.risk}; ${aggregate.rationale.trim()}). Primary (${modelDisplayName(primary.model)}): ${primary.merge_assessment.rationale.trim()}`,
		focus: aggregate.focus?.length ? aggregate.focus : primary.merge_assessment.focus,
		...(primary.merge_assessment.lower_priority ? { lower_priority: primary.merge_assessment.lower_priority } : {}),
	};
}
