# Design decisions

## Purpose

or-review produces a draft review of an OpenROAD change for a human reviewer.
It does not post. The longer-term goal is to replace the Gemini Code Assist bot
on the OpenROAD repo, but only after the benchmark and live use show the reviews
are worth reading (see *Graduation*). OpenROAD's existing `review-pr` agent
skill stays as it is in the meantime.

## Own harness, Sashiko's design

[Sashiko](https://github.com/sashiko-dev/sashiko) (Apache-2.0) is the
reference: it separates finding candidate bugs from verifying them, and makes
every pass record what it ruled out. or-review copies that design and does not
fork the code. In Sashiko, a project's prompts are compiled into the Rust
binary, and each project needs its own Rust workflow module. Every prompt change
would therefore mean a Rust rebuild in a fork whose code is mostly mailing-list,
Patchwork and kernel tooling we would not use. What or-review borrows:

- **The pipeline:** plan → specialist lanes reporting concerns and dismissals →
  lead verifier → one deep check per contested item.
- **The verifier's rules:**
  - Contested items are never dropped.
  - A dismissal that leans on callers it never quoted is suspect.
  - Several lanes dismissing the same code is a warning sign, not reassurance.
- **The profile split:** core guidance, false positives, module notes. Generated
  code notes are not built yet.
- **The benchmark format** (`Commit`, `Fixed-by`, `problem_description`).

## Runtime: pi SDK, one session per stage

Each stage is one [pi](https://github.com/earendil-works/pi) agent session with
a fixed system prompt, read-only tools, and a `submit` tool whose parameters are
the stage's output schema (TypeBox). The submitted value is validated, and a
rejected submit tells the model what to fix. Nothing from the user's own pi
setup is loaded. pi supports many providers, so the default is Gemini (the
team's key) and any stage can use another model.

`review()` in `src/core/review.ts` takes a resolved target, a profile and a
model config, and returns a `RunResult`. It does no terminal or file output. The
CLI is a thin layer around it, and a queue worker would be another.

## Reading code from git objects, not a checkout

The tools read the base and head revisions straight from the clone's object
database (`git show rev:path`, `git grep rev`, `git ls-tree`). Nothing is checked
out, the user's working tree is untouched, no path can leave the repository,
and it behaves the same on Windows and Linux. PR refs are fetched from the
upstream URL into `refs/or-review/…`, because a contributor's `origin` is often
a fork. A real checkout comes back when a sandboxed container can build and run
tests.

## Untrusted text

PR titles, bodies and commit messages are author-written and can steer a model.
Only the goal lane sees them, wrapped in `<untrusted_pr_text>`. The other lanes'
`git_log` stops at the base, and their `git_show` hides the change's own commit
messages. The agents cannot write, run anything or reach the network, which
limits what a manipulated agent could do to a misleading draft. The human
reading it is the final check.

## Lanes

The specialist lanes come from classifying 79 real OpenROAD bug fixes from
May 2025 to November 2026:

| Class | Fixes |
|---|---|
| Hierarchical vs flat netlist | 11 |
| Lifetime, stale state, journals | 16 |
| Determinism and races | 9 |
| Null, bounds, iterator invalidation, integer width | 19 |

QoR regressions, a frequent cause of reverts, are not something a static review
can catch. The hygiene pass asks for QoR validation instead.

## No limits in v1

There are no caps on diff size, tokens or cost. Every stage logs its tokens and
cost, and caps are set once real numbers exist.

## Graduation

The profile moves into OpenROAD's `.agents/` and starts posting dry-run reviews
next to Gemini Code Assist when both of these hold:

- the benchmark recall is at least 50%;
- at least 80% of findings are judged real, measured on 20 live PRs labelled by reviewers.

After that it replaces Gemini Code Assist.

## Courtside

The PR dashboard's pane copies `or-review <number>` for OpenROAD PRs (Courtside
ADR 0025). The dashboard stays stateless. A future backend queue would replace
the copy with an enqueue, calling the same `review()`.
