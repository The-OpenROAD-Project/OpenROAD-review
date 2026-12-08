# Benchmark format

A benchmark is a list of real bugs: the commit that introduced each one and the
commit that later fixed it. `openroad-review bench` reviews every introducing commit
with the profile under test and asks a judge model whether any finding is the
known bug. The share of cases hit is the recall; precision is measured
separately, by hand-labelling a sample of findings.

The field names `Commit`, `Fixed-by`, `subsystem` and `problem_description`
match Sashiko's `benchmark.json`, so cases can move between the two.

`bench/<profile>/cases.json`:

```json
[
  {
    "id": "odb-modnet-name-collision",
    "Commit": "4942ac1918…",
    "Fixed-by": "f5d83b1b02…",
    "subsystem": "odb",
    "lane": "hier-netlist",
    "problem_description": "What goes wrong, in the fixing commit's terms: the trigger, the consequence, and the function. Enough for a judge to recognise the bug in a finding without seeing the fix.",
    "buggy_locations": [
      { "file": "openroad/odb/src/db/dbInsertBuffer.cpp", "line": 512 }
    ],
    "confidence": "high",
    "notes": "How the pair was traced; anything odd."
  }
]
```

- `Commit` and `Fixed-by` are full 40-character shas, both reachable from the
  upstream default branch.
- `lane` is the profile lane expected to catch it, or `"core"` for the always-on
  lanes. It is for reporting recall per lane; the run does not see it.
- `buggy_locations` are where the bug lives at `Commit` (the lines the fix
  changed, mapped back). They help the judge and the per-lane report.
- `confidence` is how sure the tracing is that `Commit` introduced the bug:
  `high` (the fix's removed lines blame to `Commit`, and the bug is in what
  `Commit` added) or `medium` (one of two candidates, or the commit refactored
  existing logic). Low-confidence pairs are left out.
- A case reviews `Commit` alone (`Commit^..Commit`). When the bug was introduced
  across several commits of one PR, use the PR's merge-base and head instead:
  `"range": "<base>..<head>"` replaces `Commit`, and `Commit` holds the head.

Never put the fixing commit's message or diff in what the review sees; only the
judge reads `problem_description`.
