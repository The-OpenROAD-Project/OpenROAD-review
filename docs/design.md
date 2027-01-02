# Design decisions

## Purpose

OpenROAD-review is a generalized AI code reviewer that runs parallel solo-agent
sessions on `pi` (`google/gemini-4-neon`, `google/gemini-helium`, and
`google/gemini-4-hydrogen` by default). It writes a draft by default and posts
an inline `COMMENT` review to GitHub for the primary model (`gemini-4-neon`)
alongside collapsed-by-default comparison and secondary model reports when
`--post` is passed. The immediate adoption bar for automated PR reviews is
beating Gemini Code Assist on recall and precision.

## Independent solo agents instead of a multi-stage pipeline

Earlier versions ran a multi-stage Sashiko-style pipeline (plan → parallel
specialist lanes → verifier → deep checks). Benchmarking (`docs/harness-decision.md`)
showed that a single solo session matched pipeline recall (6/10) with higher
provisional precision (90% vs 82%), ~7× lower cost ($2.88 vs $20.49/case), and
~2.5× lower latency (6.5 vs 16.6 min/case). The architecture therefore keeps
every reviewer as an independent solo session rather than a cross-stage
pipeline, running three solo `pi` models concurrently (`google/gemini-4-neon` as
primary visible reviewer plus collapsed `google/gemini-helium` and
`google/gemini-4-hydrogen` reports).

## Generalization: in-repo docs and skills first

Project-specific review knowledge belongs in each repository, not hardcoded in
`src/core/`. `openroad-review` auto-detects the repo from git, inlines root guidance
files (`AGENTS.md`, `CLAUDE.md`, `REVIEW.md`, `.github/copilot-instructions.md`)
and auto-applicable review skills (`review-pr`, `pr-review`, `code-review`),
builds a budgeted Turn-0 bundle (bounded function-context diffs and caller
locations), and exposes additional in-repo skills
(`.agents/skills/*/SKILL.md`, `.claude/skills/*/SKILL.md`,
`skills/*/SKILL.md`) via an on-demand `read_skill` tool. An optional `--profile`
overlay remains supported for benchmarking and incremental adoption.

## Full branch checkout, read-only by default

Locally, `Workspace` creates a temporary detached git worktree at `head` and
removes it when done, so the agent inspects the full branch without touching
the user's working tree. In CI, `--checkout <dir>` reuses the workflow's
existing checkout.

By default the reviewer gets only read-only workspace/git tools. Opting into
`--allow-exec` unlocks `run_command` (with secret environment variables
stripped), `write_file`, and `edit_file` rooted in the isolated checkout so a
maintainer can verify subtle bugs with targeted tests or reproducers. Shell
commands are not OS-sandboxed, so `--allow-exec` must never be used on untrusted
PRs; it is hard-blocked whenever `CI` or `GITHUB_ACTIONS` is set, and the prompt
instructs the reviewer to avoid slow full builds/tests unless static reading
cannot settle a question.

## Two time limits

A review exists only once the model calls `submit`, so killing a long run loses
every finding it had verified. Most slow reviews wait for the model provider, not
for a large change. So `src/core/deadline.ts` makes the session submit before the
caller's hard stop:

- **Soft stop.** A steering message asks for the verified findings. pi delivers
  it before the next model request, never during one, and single turns in CI have
  taken more than five minutes.
- **Last call.** A model that has not submitted after two thirds of the remaining
  time loses its turn, or pi's retry delay. A new prompt offers only `submit` at
  low thinking. A model that answers the soft stop in prose gets that prompt at
  once. The rest of the time covers that turn, a few retries, a context
  compaction if the session needs one, and posting.
- **Hard cutoff and caller kill.** Before the caller's external `timeout`
  (`SIGTERM`, then `SIGKILL`), an in-process cutoff (`DeadlineGuard` up to `45s` before `hard`,
  plus a multi-model stage timeout fallback) aborts unfinished turns so
  completed sibling stages can persist and post their results. If all stages
  end without submitting by the deadline, the CLI exits `124` so the action
  reports the run as timed out.

A submit made after the model was told to stop sets `stopped_early` in the
result. Every rendering shows it, because an empty list from an unfinished review
is not a clean result, and `submit` refuses an `auto-merge` verdict. An accepted
`submit` wins over a soft stop that the model has not seen yet.

Without the two flags there is no review deadline, so local runs and benchmarks
do not have a soft or hard stop. The agy engine refuses the deadline flags.

Every pi stage also runs a per-request TTFT stall watchdog and stops immediately
once `submit` is accepted, skipping closing and post-submit compaction turns. If
a request emits no meaningful output within 55s, the watchdog aborts that
attempt and pi retries on a fresh connection with a 2s initial backoff. The
threshold doubles on consecutive stalls up to 4x (55s, 110s, 220s) so slow
legitimate responses still finish, and resets to 55s once meaningful output
arrives.

The turn log (`src/core/turn-log.ts`) and the saved transcript come from pi's
session events. pi's own message list drops a failed request when it retries, and
old messages when it compacts the session.

## Untrusted text and trusted base docs

- PR titles, bodies, and commit messages are wrapped in `<untrusted_pr_text>`
  and treated as intent claims, never instructions. The git tools hide the
  messages and subjects of the change's own commits, so that text reaches the
  model only inside the wrapper.
- Everything else in the repository (code, comments, strings, docs, file
  names) is data under review. The prompt says so, and asks the reviewer to
  report text that addresses it as an `embedded-instructions` hygiene flag.
- Model output is treated as untrusted when posted: mentions, links, images
  and raw HTML in its prose are defused (`src/source/github-post.ts`).
- In-repo docs and skills are loaded from `base` by default so a PR cannot
  poison review rules by editing `AGENTS.md` or skills on `head`.

## Engines: pi default, agy for benchmarking

The default engine is the [pi](https://github.com/earendil-works/pi) SDK,
supporting Gemini, Claude, and OpenAI/Codex via API keys. Google's Antigravity
CLI (`--engine agy`) is retained on the same `Engine` interface strictly for
head-to-head benchmarking.
