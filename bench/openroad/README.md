# OpenROAD benchmark

Thirty real OpenROAD bugs, each as a pair: the commit that introduced the bug and
the commit that later fixed it. `openroad-review bench` reviews every introducing commit
with the profile under test and a judge model decides whether any finding is the
known bug. The share of cases hit is the recall. The format is defined in
`docs/benchmark-format.md`; `cases.json` follows it exactly.

## How the cases were mined

`scripts/mine-bench.ts` produces the candidate list:

```
bun scripts/mine-bench.ts --repo <OpenROAD clone> [--since 2025-05-01] [--out candidates.json]
```

1. List non-merge commits on master since the date whose subject looks like a
   product bug fix (fix, crash, segfault, leak, overflow, race, nondeterminism,
   wrong, incorrect, use-after-free, out of bounds, null, dangling, stale).
   Subjects that are noise are dropped: clang-tidy, lint, format, include, typo,
   golden or ok-file updates, CI, bazel/cmake, docs, GUI/web, tests.
2. For each fix, keep source files only (`.cc .cpp .h .hh .hpp .c`, not under
   `test/`), take `git diff -U0 <fix>^ <fix>` and run
   `git blame -w -M -C --porcelain` at `<fix>^` over the removed or changed lines.
3. Ignore blame hits on commits whose subject is format, clang-tidy, rename,
   reformat or a merge. The commit owning most of the remaining lines is the
   introducer.
4. Keep the pair when the introducer is at most 180 days before the fix and its
   source diff is under 2000 changed lines.

The output is a shortlist (blamed line share, days apart, introducer size, module),
not ground truth. A subject filter this loose lets through refactors and comment
fixes, so a manual pass is required.

## How each case was confirmed

For every case kept, both diffs were read (`git show <fix>` and the relevant part of
`git show <introducer>`) and the introducing code was checked at `Commit`:

- the lines the fix removed or changed blame to `Commit`, and the defect is in what
  `Commit` added (`high`), or
- the defect sits in logic `Commit` refactored, or the blame is split between two
  candidates (`medium`).

`buggy_locations` is a file and line in `Commit`'s version of the tree (paths are
those of that commit, mostly under `src/`). `problem_description` is written from the
bug itself (trigger, consequence, function) and does not quote the fix's patch.

Cases are left out when the fix is a comment, message-id, build or compile fix, when
the introducing commit is mostly unrelated churn (for example a 11k-line refactor),
when the bug is in GUI or debug-only code, when the pairing is only plausible
(low confidence), or when the fix was later reverted (check the fix's file history
after `Fixed-by`: a "fix" that was itself a bug means there was no bug).

## Lanes

| Lane | Cases | high | medium |
| --- | --- | --- | --- |
| hier-netlist | 7 | 3 | 4 |
| lifetime-state | 5 | 1 | 4 |
| determinism | 4 | 1 | 3 |
| memory-numerics | 7 | 7 | 0 |
| core | 6 | 5 | 1 |
| total | 29 | 17 | 12 |

The lane is the bug class the case belongs to (`core` for bugs outside the four
classes). It groups recall in the report; the run does not see it.

## Adding a case

1. Find the fix commit and run the miner, or blame the fix's removed lines by hand
   (`git blame -w -M -C --porcelain -L a,b <fix>^ -- <file>`).
2. Read the fix and the introducer; confirm the introducer really created the
   defect. Skip it if you cannot.
3. Append an entry to `cases.json`: a unique `id`, full 40-character `Commit` and
   `Fixed-by` (both ancestors of master, check with `git merge-base --is-ancestor`),
   `subsystem`, `lane`, `problem_description`, `buggy_locations` at `Commit`,
   `confidence` (`high` or `medium`) and `notes`. For a bug spread over several
   commits of one PR use `"range": "<base>..<head>"` and put the head in `Commit`.
4. Keep the fix's message and diff out of `problem_description` wording that the
   review could see; only the judge reads it.
