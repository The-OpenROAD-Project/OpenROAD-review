# or-review

A generalized solo-agent AI code reviewer. Point it at a pull request, a commit,
or a range in any git repository. It checks out the full branch, discovers the
repository's own review documentation and skills, runs one focused reviewer
agent, and writes a **draft** (`review.md` and `findings.json`) — or posts an
inline `COMMENT` review to GitHub when `--post` is passed.

```sh
or-review 12345
or-review https://github.com/org/repo/pull/12345
or-review --range origin/main..my-branch
```

## How it works

1. **Full branch checkout.** Locally, `or-review` creates a temporary detached
   git worktree at `head` (cleaned up after the run), leaving your working tree
   and branches untouched. In CI, pass `--checkout <dir>` to inspect an already
   checked-out branch directly.
2. **In-repo docs and skills (trusted from `base`).** Root guidance files
   (`AGENTS.md`, `CLAUDE.md`, `REVIEW.md`, `.github/copilot-instructions.md`)
   are inlined from the `base` commit, and agent skills
   (`.agents/skills/*/SKILL.md`, `.claude/skills/*/SKILL.md`, `skills/*/SKILL.md`)
   are exposed via `read_skill`. Reading from `base` prevents an untrusted PR
   from injecting review instructions by editing `AGENTS.md` or skills.
3. **One solo reviewer.** A single agent session inspects the diff and the full
   checked-out codebase, checks callers/callees/invariants, and submits
   verified findings with concrete triggers, consequences, and quoted code.
4. **Optional `--profile` overlay.** Works zero-config on any repo. Pass
   `--profile <name|dir>` (e.g. `--profile openroad`) to layer extra focus
   briefs, module notes, and hygiene checks on top of in-repo docs.

## Security & tool modes

- **Default (`read-only`):** `read_file`, `grep`, `find_files`, `list_dir`,
  `pr_diff`, `git_log`, `git_show`, `git_blame`, `read_skill`, and `submit`.
  No shell, no file writes, no network. Safe for automated CI runs on untrusted PRs.
- **Local opt-in (`--allow-exec`):** adds `run_command`, `write_file`, and
  `edit_file` confined to the isolated branch checkout so a maintainer can let
  the reviewer run targeted tests or small reproducers when static reading
  cannot settle a question. Hard-blocked when `CI` or `GITHUB_ACTIONS` is set,
  and prompted to avoid slow full builds or broad test suites.

## Setup

Requires [Bun](https://bun.sh) 1.4+, `git`, the [GitHub CLI](https://cli.github.com)
(`gh auth login` for PR numbers and `--post`), and an API key for your model
provider.

```sh
git clone git@github.com:The-OpenROAD-Project-private/or-review.git
cd or-review
bun install
bun link
or-review doctor
```

### Models & providers

Default model is `google/gemini-4-neon` (uses `GEMINI_API_KEY`). Because
`or-review` runs on [pi](https://github.com/earendil-works/pi), any supported
provider works via API key:

- **Gemini (default / CI):** `GEMINI_API_KEY`, e.g. `--model google/gemini-4-neon`
- **Claude:** `ANTHROPIC_API_KEY`, e.g. `--model anthropic/claude-sonnet-4-5`
- **OpenAI / Codex:** `OPENAI_API_KEY`, e.g. `--model openai/gpt-5.3-codex`

### Configuration

Optional `~/.or-review/config.json`:

```json
{
  "repo_path": "/path/to/repo",
  "profile": "openroad",
  "engine": "pi",
  "runs_dir": "/somewhere/else",
  "models": {
    "default": { "model": "google/gemini-4-neon", "thinking": "high" },
    "stages": {
      "judge": { "model": "google/gemini-3.8-flash", "thinking": "low" }
    }
  }
}
```

When `repo_path` is omitted, `or-review` uses the current git repository.

## Usage

```sh
or-review 12345                                     # PR in current/configured repo
or-review https://github.com/org/repo/pull/12345    # any GitHub PR
or-review --commit 4942ac1918                       # one commit
or-review --range origin/main..my-branch            # local branch range
or-review 12345 --allow-exec                        # local-only: enable shell + edit in isolated worktree
or-review 12345 --checkout "$GITHUB_WORKSPACE" --post  # CI: use existing checkout and post PR review (see docs/ci.md)
or-review 12345 --engine agy                        # benchmark against Antigravity CLI
or-review 12345 --json                              # findings.json on stdout
```

Each run writes `~/.or-review/runs/.../`:
- `review.md` — human-readable draft
- `findings.json` — structured `RunResult` (`src/core/schema.ts`)
- `transcripts/` — full agent session transcript

## Benchmark

```sh
or-review bench --profile openroad --only case-a,case-b
or-review bench --profile openroad --engine agy --only case-a,case-b
or-review bench-compare ~/.or-review/bench/<run1> ~/.or-review/bench/<run2>
```

## Layout

| Path | What |
|---|---|
| `src/core/` | Solo reviewer (`review.ts`), `pi` & `agy` engines (`agent.ts`, `agy.ts`), tool definitions & CI guardrails (`tools.ts`), data contracts (`schema.ts`), universal prompts (`prompts/`). |
| `src/source/` | Git target resolution (`target.ts`), branch checkout workspace (`workspace.ts`), trusted base doc/skill discovery (`repo-context.ts`), git object view (`repo-view.ts`), GitHub PR review posting (`github-post.ts`). |
| `src/cli/` | CLI entrypoint (`main.ts`), config (`config.ts`), markdown renderer (`render.ts`), run artifacts (`runs.ts`). |
| `src/bench/` | Benchmark runner (`bench.ts`) and run comparison (`compare.ts`). |
| `profiles/openroad/` | Optional OpenROAD profile overlay for benchmarking. |

## Develop

```sh
bun run check      # tsc + bun test (runs on a scripted fake model, no API key)
```
