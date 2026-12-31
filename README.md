# OpenROAD-review

[![CI](https://github.com/The-OpenROAD-Project/OpenROAD-review/actions/workflows/ci.yml/badge.svg)](https://github.com/The-OpenROAD-Project/OpenROAD-review/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
![Bun](https://img.shields.io/badge/runtime-Bun%201.4-black)

An AI code reviewer that reads the whole branch, not just the diff. By default,
three parallel `pi` agents check out the change, follow callers and invariants
through the full codebase, apply your repository's own review guidance, and
report only findings backed by a concrete trigger and quoted code.

Built by the OpenROAD Project for its own repositories; nothing in the engine is
OpenROAD-specific. It works on any git repository, with any model you have an
API key for.

```sh
openroad-review 12345                                  # a PR in the current repo
openroad-review https://github.com/org/repo/pull/12345 # any GitHub PR
openroad-review --range origin/main..my-branch         # a local branch, before you open the PR
```

## Why

On five OpenROAD pull requests that Gemini Code Assist had already reviewed,
run against the same pre-fix commits with no configuration beyond the
repository's own `AGENTS.md` and skills:

| | Real bugs found | False positives | Precision |
|---|---:|---:|---:|
| **OpenROAD-review** (`google/gemini-4-neon`, thinking high) | **6** | **0** | **100%** |
| Gemini Code Assist | 5 | 6 | 45% |

OpenROAD-review found more real bugs on 4 of 5 PRs and tied on the fifth.
Mean cost was $5.20 and 8 minutes per PR. Five PRs is a small sample; the
bundled benchmark (`bench/openroad/`) measures recall on a larger set.

## How it works

1. **Whole-branch checkout.** Locally it creates a temporary detached git
   worktree at `head` and removes it afterwards; your working tree and branches
   are untouched. In CI, `--checkout <dir>` points it at an existing checkout.
2. **Your repository's guidance, from the base commit.** `AGENTS.md`,
   `CLAUDE.md`, `REVIEW.md` and `.github/copilot-instructions.md` are added to
   the prompt. Auto-applicable review skills (`review-pr`, `pr-review`,
   `code-review`) are pre-inlined, and additional skills in `.agents/skills/`,
   `.claude/skills/` and `skills/` are available through `read_skill`. They are
   read from `base`, so a pull request cannot rewrite its own review
   instructions.
3. **Parallel reviewers with Turn-0 context.** Before the first turn, a local
   sub-second pass expands bounded function context around changed hunks and
   pre-computes caller locations for modified symbols. By default on `pi`,
   three parallel reviewer sessions (`google/gemini-4-neon`,
   `google/gemini-helium`, and `google/gemini-4-hydrogen`) then read the diff
   and the codebase independently, check the goal, the implementation and the
   execution flow, and submit only findings verified against the code. Passing a
   single `--model` runs one solo reviewer session.
4. **A merge assessment.** Each review opens with an advisory call:
   `auto-merge` (safe to merge once CI passes, e.g. a tests-only change) or
   `human-review`, with a risk level and a short rationale. A `human-review`
   call lists where a maintainer should focus, most important first, and what
   needs only a skim. Any bug or question forces `human-review`; a repository
   can state its own merge policy in its review docs. The call is recorded in
   `findings.json` and as a hidden
   `<!-- openroad-review:merge-assessment verdict=... risk=... -->` marker in
   the posted review, so it can be compared later with what maintainers did.
   It is never submitted as an approval.
5. **A draft by default.** It writes `review.md` and `findings.json`. With
   `--post` it submits a GitHub `COMMENT` review: severity-coloured inline
   comments for the default model (`google/gemini-4-neon`), proposed fixes in
   plain fenced code blocks for maintainers to review and apply themselves
   (never one-click suggestion blocks), a summary table, and in multi-model
   runs collapsed-by-default `<details>` blocks for the model comparison table
   and the other models (`google/gemini-helium`, `google/gemini-4-hydrogen`). It
   never approves or requests changes.

## Quick start

Requires [Bun](https://bun.sh) 1.4+, `git`, the [GitHub CLI](https://cli.github.com)
(`gh auth login`, for PR numbers and `--post`), and an API key.

```sh
git clone https://github.com/The-OpenROAD-Project/OpenROAD-review.git
cd OpenROAD-review
bun install && bun link
export GEMINI_API_KEY=...
openroad-review doctor
cd /path/to/your/repo && openroad-review 12345
```

### Models

The default runs three parallel `pi` sessions: `google/gemini-4-neon` (primary),
`google/gemini-helium`, and `google/gemini-4-hydrogen`. Pass `--model` with one
model ID or a comma-separated list to override. Any provider supported by
[pi](https://github.com/earendil-works/pi) works with its API key or Google Cloud credentials:

| Provider | Credentials | Example |
|---|---|---|
| Gemini (default) | `GEMINI_API_KEY` | `--model google/gemini-4-neon` |
| Google Vertex AI | `GOOGLE_CLOUD_API_KEY`, or a credentials file (`GOOGLE_APPLICATION_CREDENTIALS` or `gcloud` ADC) + `GOOGLE_CLOUD_PROJECT` + `GOOGLE_CLOUD_LOCATION` (`global` for `gemini-4-neon`) | `--model google-vertex/gemini-4-neon` |
| Claude | `ANTHROPIC_API_KEY` | `--model anthropic/claude-sonnet-4-5` |
| OpenAI / Codex | `OPENAI_API_KEY` | `--model openai/gpt-5.3-codex` |

## Run it on pull requests

```yaml
# .github/workflows/openroad-review.yml
name: OpenROAD Review

on:
  pull_request_target:
    types: [opened, reopened, ready_for_review]
  issue_comment:
    types: [created]

permissions:
  contents: read

jobs:
  review:
    uses: The-OpenROAD-Project/OpenROAD-review/.github/workflows/pr-review.yml@v2
    with:
      auto_review: true
      app_id: ${{ vars.OPENROAD_REVIEW_APP_ID }}
    secrets:
      GEMINI_API_KEY: ${{ secrets.GEMINI_API_KEY }}
      OPENROAD_REVIEW_APP_PRIVATE_KEY: ${{ secrets.OPENROAD_REVIEW_APP_PRIVATE_KEY }}
```

Every non-draft PR, fork PRs included, is reviewed automatically when opened,
reopened or marked ready for review (toggled by `auto_review`). Contributors
with write access can also comment `/review` to request a review on demand
(including on drafts). The reusable workflow handles event filtering, per-PR
concurrency, read-only PR checkout, comment reactions (`👀` → `🚀`/`😕`), the
neutral `OpenROAD Review` check run, a notice on the PR when a review times out
or fails, and minimizing earlier bot reviews as outdated. After 30 minutes, a
review is asked to submit what it has verified, and says that it stopped early.
After 45 minutes, it is stopped.

Full inputs, direct composite-action examples, private-org examples, and the CI
security model are in [docs/ci.md](docs/ci.md); GitHub App setup is in
[docs/github-app.md](docs/github-app.md).

## Teaching it your repository

Write review guidance where every agent will find it, not in this tool:

- **`AGENTS.md` / `CLAUDE.md` / `REVIEW.md`** at the repository root: what the
  code does, its invariants, the mistakes reviewers keep catching, and what is
  *not* a bug here. This is inlined into every review.
- **Skills** (`.agents/skills/<name>/SKILL.md`, `.claude/skills/<name>/SKILL.md`
  or `skills/<name>/SKILL.md`): longer procedures, such as a `review-pr` checklist
  or the threading rules of one module. The reviewer sees each skill's name and
  description and reads the ones that apply.

Describe bug classes and code shapes ("a cache keyed by pointer outlives the
object"), not individual past bugs. Guidance is read from the PR's base commit,
so changes take effect after they merge.

For knowledge you want to keep outside the target repository, a profile
overlay adds focus briefs, module notes and a hygiene checklist:
`--profile <dir>`. See [docs/profile-format.md](docs/profile-format.md).

## Tools and safety

| Mode | Tools | Where |
|---|---|---|
| Default | `read_file`, `read_files`, `grep`, `batch_grep`, `find_files`, `list_dir`, `pr_diff`, `git_log`, `git_show`, `git_blame`, `read_skill`, `submit` | Everywhere. No shell, no checkout writes. On shallow clones, git history tools may run a bounded fetch from the configured upstream remote to deepen past a shallow boundary (and annotate output if history stays incomplete). |
| `--allow-exec` | adds `run_command` (secret env vars stripped), `write_file`, `edit_file` rooted in the temporary checkout (not OS-sandboxed) | Local only. Refused when `CI` or `GITHUB_ACTIONS` is set. |

With `--allow-exec` the reviewer is told to run something only when reading
cannot settle a question, and to prefer a targeted test or a small reproducer
over a full build. Shell commands are not sandboxed — **do not use
`--allow-exec` on untrusted PRs**; only enable it on code you trust to run on
your machine.

## Usage

```sh
openroad-review 12345                       # review a PR
openroad-review --commit 4942ac1918         # review one commit
openroad-review --range main..feature       # review a range
openroad-review 12345 --model anthropic/claude-sonnet-4-5 --thinking medium
openroad-review 12345 --allow-exec          # local: let it run targeted tests
openroad-review 12345 --labels "bug,enhancement,Memory,Runtime" --post
openroad-review 12345 --post                # post a COMMENT review with inline comments
openroad-review 12345 --json                # findings.json on stdout
openroad-review 12345 --trace               # log tool calls, thought summaries and model turns as they happen
openroad-review config                      # print the resolved configuration
```

Each run writes `~/.openroad-review/runs/<run>/` with `review.md` (the draft),
`findings.json` (`RunResult`, see `src/core/schema.ts`) and `transcripts/`.

Optional `~/.openroad-review/config.json`:

```json
{
  "repo_path": "/path/to/repo",
  "models": {
    "default": { "model": "google/gemini-4-neon", "thinking": "high" },
    "reviews": [
      { "model": "google/gemini-4-neon", "thinking": "high" },
      { "model": "google/gemini-helium", "thinking": "high" },
      { "model": "google/gemini-4-hydrogen", "thinking": "high" }
    ],
    "stages": { "judge": { "model": "google/gemini-3.8-flash", "thinking": "low" } }
  }
}
```

`models.reviews` applies to `--engine pi` (`--engine agy` still runs one model
from `models.stages.review` or `models.default`). `stages.judge` sets the model
`bench` uses to grade findings. Environment overrides: `OPENROAD_REVIEW_HOME`,
`OPENROAD_REVIEW_MODEL`, `OPENROAD_REVIEW_REPO_PATH`.

## Benchmark

`bench/openroad/` holds real OpenROAD bugs, each with the commit that
introduced it and the commit that fixed it. `bench` reviews every introducing
commit and reports how many bugs the review caught.

```sh
openroad-review bench --only case-a,case-b
openroad-review bench --engine agy   # same cases on the Antigravity CLI
openroad-review bench-compare ~/.openroad-review/bench/<run1> ~/.openroad-review/bench/<run2>
```

Format: [docs/benchmark-format.md](docs/benchmark-format.md). Engines:
[docs/modes.md](docs/modes.md).

## Layout

| Path | What |
|---|---|
| `src/core/` | The reviewer (`review.ts`), the pi and agy engines, tools and CI guardrails (`tools.ts`), data contracts (`schema.ts`), prompts. |
| `src/source/` | Target resolution, branch checkout, base-commit guidance discovery, GitHub review posting. |
| `src/cli/` | Command line, configuration, Markdown rendering, run directories. |
| `src/action/` | GitHub Action gate, finalize (check run, reactions, timeout and failure notices, outdated review minimization), and minimal GitHub REST/GraphQL client. |
| `src/bench/` | Benchmark runner and run comparison. |
| `bench/openroad/` | Benchmark of real OpenROAD bugs. |
| `action.yml`, `.github/workflows/pr-review.yml`, `app-manifest.json` | GitHub Action, reusable workflow, and GitHub App manifest. |

Design rationale: [docs/design.md](docs/design.md).

## Contributing

```sh
bun run check   # tsc + bun test; the review test runs on a scripted fake model, no API key needed
```

Read [AGENTS.md](AGENTS.md) first. Prompt and profile changes are judged by
`openroad-review bench` before and after, at the same model.

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
