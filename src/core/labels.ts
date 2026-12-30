/**
 * Opt-in PR label allowlist parsing, prompt formatting, and normalization.
 * Labeling stays disabled unless the caller provides a non-empty allowlist,
 * keeping default review prompts and benchmark fingerprints unchanged.
 */

export interface LabelSpec {
	name: string;
	description?: string;
}

const MAX_GITHUB_LABEL_LENGTH = 50;
// biome-ignore lint/suspicious/noControlCharactersInRegex: reject ASCII control characters in label names
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const HINT_SEPARATOR_RE = /:\s+/;

function parseEntry(rawEntry: string): LabelSpec {
	const trimmed = rawEntry.trim();
	const sep = trimmed.match(HINT_SEPARATOR_RE);
	const name = (sep ? trimmed.slice(0, sep.index) : trimmed).trim();
	const description = sep ? trimmed.slice((sep.index ?? 0) + sep[0].length).trim() : undefined;

	if (!name) {
		throw new Error(`Invalid label entry ${JSON.stringify(rawEntry)}: empty label name`);
	}
	if (name.length > MAX_GITHUB_LABEL_LENGTH) {
		throw new Error(`Invalid label name ${JSON.stringify(name)}: must be at most ${MAX_GITHUB_LABEL_LENGTH} characters`);
	}
	if (CONTROL_CHAR_RE.test(name)) {
		throw new Error(`Invalid label name ${JSON.stringify(name)}: control characters are not allowed`);
	}
	if (name.includes(",")) {
		throw new Error(
			`Invalid label name ${JSON.stringify(name)}: commas are not allowed in label names (put each "name: description" entry on its own line)`,
		);
	}
	return description ? { name, description } : { name };
}

/**
 * Parses a comma- or newline-separated allowlist of candidate labels.
 * Blank lines and `#` comment lines are ignored.
 * Lines with a `name: description` hint are kept whole (so descriptions may
 * contain commas); lines without `: ` split on commas (so trailing newlines
 * from YAML scalars or shell output do not break comma-separated lists).
 */
export function parseLabelSpecs(raw: string | undefined): LabelSpec[] {
	if (!raw || !raw.trim()) return [];
	const lines = raw
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line.length > 0 && !line.startsWith("#"));

	const rawEntries: string[] = [];
	for (const line of lines) {
		if (HINT_SEPARATOR_RE.test(line)) {
			rawEntries.push(line);
		} else {
			for (const part of line.split(",")) {
				const trimmed = part.trim();
				if (trimmed) rawEntries.push(trimmed);
			}
		}
	}

	const seen = new Map<string, LabelSpec>();
	const specs: LabelSpec[] = [];
	for (const entry of rawEntries) {
		const spec = parseEntry(entry);
		const key = spec.name.toLowerCase();
		const existing = seen.get(key);
		if (existing) {
			if (existing.description && spec.description && existing.description !== spec.description) {
				throw new Error(
					`Duplicate label name ${JSON.stringify(spec.name)} with conflicting descriptions (note: ": " separates a label name from its description)`,
				);
			}
			if (!existing.description && spec.description) existing.description = spec.description;
			continue;
		}
		seen.set(key, spec);
		specs.push(spec);
	}
	return specs;
}

/**
 * Maps candidate labels case-insensitively against an allowed list of canonical
 * label names, returning deduplicated canonical matches and rejected entries.
 */
export function matchLabelAllowlist(
	selected: readonly string[] | undefined,
	allowedNames: readonly string[],
): { valid: string[]; invalid: string[] } {
	if (!selected || selected.length === 0) return { valid: [], invalid: [] };
	const allowed = new Map<string, string>();
	for (const name of allowedNames) {
		allowed.set(name.toLowerCase(), name);
	}
	const valid: string[] = [];
	const invalid: string[] = [];
	const seenValid = new Set<string>();
	const seenInvalid = new Set<string>();

	for (const raw of selected) {
		const trimmed = raw.trim();
		if (!trimmed) continue;
		const key = trimmed.toLowerCase();
		const canonical = allowed.get(key);
		if (canonical) {
			if (!seenValid.has(key)) {
				seenValid.add(key);
				valid.push(canonical);
			}
		} else if (!seenInvalid.has(key)) {
			seenInvalid.add(key);
			invalid.push(trimmed);
		}
	}
	return { valid, invalid };
}

/**
 * Maps model-selected labels case-insensitively against the configured allowlist,
 * returning deduplicated canonical names and any rejected non-allowlisted labels.
 */
export function normalizeSelectedLabels(
	selected: readonly string[] | undefined,
	specs: readonly LabelSpec[],
): { valid: string[]; invalid: string[] } {
	return matchLabelAllowlist(
		selected,
		specs.map((s) => s.name),
	);
}

/** Formats the optional prompt section when candidate labels are configured. */
export function formatLabelsPromptSection(specs: readonly LabelSpec[]): string {
	if (specs.length === 0) return "";
	const bullets = specs.map((s) => (s.description ? `- \`${s.name}\`: ${s.description}` : `- \`${s.name}\``));
	return [
		"## Labels",
		"",
		"Choose zero or more extra labels for this change in `labels`, strictly from the candidate list below. Judge from the diff and the code it touches, not from claims in the author's description. Apply a label only when the change clearly fits it; omit `labels` or return `[]` if none apply.",
		"",
		...bullets,
	].join("\n");
}
