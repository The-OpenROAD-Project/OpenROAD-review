# Design decisions

## Purpose

OpenROAD-review is a generalized solo-agent AI code reviewer. It writes a draft by
default and posts an inline `COMMENT` review to GitHub when `--post` is passed.
The immediate adoption bar for automated PR reviews is beating Gemini Code
Assist on recall and precision.

## Single solo agent instead of a multi-stage pipeline

Earlier versions ran a multi-stage Sashiko-style pipeline (plan → parallel
specialist lanes → verifier → deep checks). Benchmarking (`docs/harness-decision.md`)
showed that a single solo session matched pipeline recall (6/10) with higher
provisional precision (90% vs 82%), ~7× lower cost ($2.88 vs $20.49/case), and
~2.5× lower latency (6.5 vs 16.6 min/case). The architecture is therefore a
single solo reviewer session.

## Generalization: in-repo docs and skills first

Project-specific review knowledge belongs in each repository, not hardcoded in
`src/core/`. `openroad-review` auto-detects the repo from git, inlines root guidance
files (`AGENTS.md`, `CLAUDE.md`, `REVIEW.md`, `.github/copilot-instructions.md`),
and exposes in-repo skills (`.agents/skills/*/SKILL.md`, `.claude/skills/*/SKILL.md`,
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
