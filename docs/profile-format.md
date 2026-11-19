# Profile format

A profile is everything project-specific about a review: which repo, what its
reviewers care about, which specialist lanes exist, and the notes that keep the
model from false positives. The engine (`src/core/`) holds only universal
procedure; a profile holds only judgment about one codebase. The layout follows
Sashiko's three layers (core review guidance, maintainer notes, code notes);
code notes generated from the source are not built yet.

```
profiles/<name>/
  profile.json          manifest (below)
  core.md               orientation and hard rules; every stage reads it
  false-positives.md    patterns that are not bugs, and dismissals that are never valid
  hygiene.md            the hygiene checks, one `## <check-id>` section each
  lanes/<lane-id>.md    one file per specialist lane
  maintainers/*.md      per-module notes, chosen by the paths a diff touches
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
      "summary": "One sentence the planner reads to decide whether the lane applies.",
      "hint_paths": ["openroad/odb/**", "openroad/dbSta/**"]
    }
  ],
  "exclude_from_diff": ["**/*.ok", "**/*.def", "**/*.lef", "**/*.lib"]
}
```

- `lanes[].hint_paths` are globs. A lane whose globs match no changed file is
  still offered to the planner, which may run it anyway; the globs are a hint,
  not a filter.
- `path_aliases` (optional) maps an old path prefix to the current one, e.g.
  `{ "src/": "openroad/" }`, so `hint_paths` and note `paths` written for
  today's layout also match revisions from before a directory move.
- `exclude_from_diff` drops files from the diff the lanes are shown (golden
  outputs, large test inputs). They stay listed by name and readable through
  the tools.

## Lane files

A lane file is the specialist's brief. It is appended to the universal lane
procedure (`src/core/prompts/lane.md`), which already says how to report
concerns and dismissals and what counts as proof. A lane file says:

- **What to hunt**: the bug classes, each with the code shapes that signal it
  in this codebase (type names, functions, idioms).
- **How to prove it**: what to read to confirm or rule out each class (the
  callers, the guard, the callback, the container's ordering).
- **Not this lane**: what belongs to another lane, so lanes do not overlap.

Lanes report correctness bugs only. Style, tests and process belong to
`hygiene.md`.

## Maintainer notes

```markdown
---
title: odb (OpenDB)
paths: ["openroad/odb/**"]
---
Notes…
```

A note is included in every lane's and verifier's prompt when any changed
file matches one of its `paths`, or when an added or removed line mentions one
of its `symbols` (whole-word match). Symbols reach the mistakes other modules
make with a module's API: an rsz change that opens an
`IncrementalParasiticsGuard` gets the est notes.

```markdown
---
title: est (parasitics estimation)
paths: ["openroad/est/**"]
symbols: ["IncrementalParasiticsGuard", "estimateParasitics"]
---
``` Notes hold what the code cannot show:
invariants, ownership rules, conventions, past mistakes. They are short (aim
for under 150 lines) and state facts a reviewer can check in the source.

## `hygiene.md`

```markdown
## bazel-registration
Flag when …  OK when …  N/A when …
```

Each `##` heading is a check id. The hygiene stage reports `ok`, `flag` or
`n/a` for every check, so the list is the whole contract.
