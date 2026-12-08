# Profile format

Most repositories need no profile. OpenROAD-review reads the target
repository's own guidance (`AGENTS.md`, `CLAUDE.md`, `REVIEW.md`,
`.github/copilot-instructions.md`) and skills (`.agents/skills/*/SKILL.md`,
`.claude/skills/*/SKILL.md`, `skills/*/SKILL.md`) from the base commit. Put
review knowledge there first: it helps every agent that works on the repo, not
just this reviewer.

A profile is an optional overlay, passed with `--profile <name|dir>`, for
knowledge you do not want in the target repository: extra focus briefs,
per-module notes, false-positive lists, and a hygiene checklist. The engine
(`src/core/`) holds only universal procedure; a profile holds only judgment
about one codebase. `profiles/openroad/` is the bundled example and the one the
OpenROAD benchmark runs against.

```
profiles/<name>/
  profile.json          manifest (below)
  core.md               orientation and hard rules, added to the system prompt
  false-positives.md    patterns that are not bugs, and dismissals that are never valid
  hygiene.md            hygiene checks, one `## <check-id>` section each
  lanes/<id>.md         one focus brief per file
  maintainers/*.md      per-module notes, chosen by the paths and symbols a diff touches
```

## `profile.json`

```json
{
  "name": "openroad",
  "repo": "The-OpenROAD-Project/OpenROAD",
  "remote_url": "https://github.com/The-OpenROAD-Project/OpenROAD.git",
  "default_branch": "master",
  "lanes": [
    {
      "id": "hier-netlist",
      "title": "Hierarchical vs flat netlist",
      "file": "lanes/hier-netlist.md",
      "summary": "One sentence describing what the brief covers.",
      "hint_paths": ["src/odb/**", "src/dbSta/**"]
    }
  ],
  "exclude_from_diff": ["**/*.ok", "**/*.def", "**/*.lef", "**/*.lib"]
}
```

- `remote_url` is where PR refs are fetched from, so a review never trusts the
  local clone's `origin`.
- `lanes` lists focus briefs. Each brief is appended to the reviewer's built-in
  focus areas (`src/core/prompts/lanes/*.md`); `summary` and `hint_paths`
  document what the brief covers.
- `path_aliases` (optional) maps an old path prefix to the current one, e.g.
  `{ "src/": "openroad/" }`, so note `paths` written for today's layout also
  match revisions from before a directory move.
- `exclude_from_diff` drops files from the inlined diff (golden outputs, large
  test inputs). They stay listed by name and readable through the tools.

## Focus briefs (`lanes/*.md`)

A brief tells the reviewer what to hunt in one area of the codebase:

- **What to hunt**: the bug classes, each with the code shapes that signal it
  here (type names, functions, idioms).
- **How to prove it**: what to read to confirm or rule out each class (the
  callers, the guard, the callback, the container's ordering).

Briefs cover correctness. Style, tests and process belong in `hygiene.md`.

## Maintainer notes

```markdown
---
title: est (parasitics estimation)
paths: ["src/est/**"]
symbols: ["IncrementalParasiticsGuard", "estimateParasitics"]
---
Notes…
```

A note is added to the system prompt when any changed file matches one of its
`paths`, or when an added or removed line mentions one of its `symbols`
(whole-word match). Symbols reach the mistakes other modules make with a
module's API. Notes hold what the code cannot show: invariants, ownership
rules, conventions, past mistakes. Keep them short (under 150 lines) and state
facts a reviewer can check in the source.

## `hygiene.md`

```markdown
## bazel-registration
Flag when …  OK when …  N/A when …
```

Each `##` heading is a check id. The reviewer must report `ok`, `flag` or `n/a`
for every check, so the list is the whole contract.

## Fingerprint

Every report carries a fingerprint of the profile directory plus the engine
prompts, so a benchmark result names exactly which prompt set produced it.
