/**
 * The read-only git commands agy may run, as one regular expression for an
 * agy permission rule (`command(regex:…)`). It mirrors pi's git tools: log,
 * show, diff, blame and grep, with an allow-list of options. Anything not on
 * the list does not match, which keeps out every option that writes a file or
 * runs a program (`--output`, `-O`/`--open-files-in-pager`, `--ext-diff`) or
 * reaches past the review's two revisions (`--all`, `--branches`, `--glob`).
 *
 * agy itself refuses unquoted shell operators (`;`, `&&`, `|`, redirects)
 * before rules are checked. The expression excludes them too, along with `$`
 * and backticks, so no expansion can happen inside an allowed command. It uses
 * no lookaround, so it means the same in JavaScript and in agy's Go (RE2).
 */

/** Characters no unquoted argument may contain. */
const UNSAFE = String.raw`;&|<>$\x60"'`;
const VALUE = `[^ ${UNSAFE}]+`;
const QUOTED = String.raw`("[^"$\x60\\]*"|'[^']*')`;

const OPTIONS = [
	String.raw`-[0-9]+`,
	`-n ?[0-9]+`,
	`--max-count=[0-9]+`,
	`--skip=[0-9]+`,
	`--oneline`,
	`--stat`,
	`--shortstat`,
	`--numstat`,
	`--name-only`,
	`--name-status`,
	`-p`,
	`--patch`,
	`-s`,
	`--no-patch`,
	`-U[0-9]+`,
	`--unified=[0-9]+`,
	`-w`,
	`--ignore-all-space`,
	`-b`,
	`-M[0-9]*%?`,
	`-C[0-9]*`,
	`-A ?[0-9]+`,
	`-B ?[0-9]+`,
	`-W`,
	`--function-context`,
	`-L ?(${VALUE}|${QUOTED})`,
	`--follow`,
	`--no-merges`,
	`--first-parent`,
	`--reverse`,
	`--date=[a-z-]+`,
	`--since=(${VALUE}|${QUOTED})`,
	`--until=(${VALUE}|${QUOTED})`,
	`--author=(${VALUE}|${QUOTED})`,
	`--grep=(${VALUE}|${QUOTED})`,
	`--format=(${VALUE}|${QUOTED})`,
	`--pretty=(${VALUE}|${QUOTED})`,
	`--abbrev-commit`,
	`--no-color`,
	`--word-diff`,
	`-S ?(${VALUE}|${QUOTED})`,
	`-G ?(${VALUE}|${QUOTED})`,
	`-n`,
	`-i`,
	`--ignore-case`,
	`-E`,
	`--extended-regexp`,
	`-F`,
	`--fixed-strings`,
	`-P`,
	`-I`,
	`-l`,
	`--files-with-matches`,
	`-c`,
	`--count`,
	`-e`,
	`-h`,
	`-H`,
	`--full-name`,
	`--line-porcelain`,
	`--porcelain`,
	`-t`,
	`--`,
];

/** A bare argument: a revision, `rev:path`, a path or a pattern. It may not start with `-`. */
const BARE = `[^- ${UNSAFE}][^ ${UNSAFE}]*`;

export const GIT_READ_REGEX = `^git (log|show|diff|blame|grep)( (${OPTIONS.join("|")}|${QUOTED}|${BARE}))*$`;

/** The agy permission rule. */
export const GIT_READ_RULE = `command(regex:${GIT_READ_REGEX})`;

export function isAllowedGitCommand(command: string): boolean {
	return new RegExp(GIT_READ_REGEX).test(command);
}
