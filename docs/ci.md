# Automated PR reviews in GitHub Actions

OpenROAD-review runs in CI two ways. Both run the same read-only reviewer and
post a non-blocking `COMMENT` review with inline findings.

| Option | Use when |
|---|---|
| **Composite action** (`uses: The-OpenROAD-Project/OpenROAD-review@main`) | You want one step inside your own job and control checkout yourself. |
| **Reusable workflow** (`.github/workflows/pr-review.yml`) | You want a whole job (checkout, concurrency, artifacts) from one `uses:` line. |

## Composite action

```yaml
name: AI Code Review

on:
  pull_request:
    types: [opened, synchronize, ready_for_review]

permissions:
  contents: read
  pull-requests: write

jobs:
  review:
    if: ${{ !github.event.pull_request.draft }}
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          ref: refs/pull/${{ github.event.pull_request.number }}/head
          fetch-depth: 0
      - uses: The-OpenROAD-Project/OpenROAD-review@main
        with:
          gemini_api_key: ${{ secrets.GEMINI_API_KEY }}
```

| Input | Default | Meaning |
|---|---|---|
| `pr_number` | triggering PR | PR to review. |
| `checkout_path` | `.` | Where the PR branch is checked out (needs `fetch-depth: 0`). |
| `model` | `google/gemini-4-neon` | `provider/model-id`. |
| `thinking` | `high` | `off`, `low`, `medium`, `high`. |
| `profile` | empty | Optional profile overlay; empty means in-repo docs and skills only. |
| `post` | `true` | `false` runs a dry run that only writes `review.md` and `findings.json`. |
| `github_token` | `github.token` | Reads the PR and posts the review. |
| `gemini_api_key` / `anthropic_api_key` / `openai_api_key` | empty | Key for the chosen provider. |

Output `review_dir` holds the run directories with `review.md` and `findings.json`.

## Reusable workflow

```yaml
jobs:
  review:
    if: ${{ !github.event.pull_request.draft }}
    uses: The-OpenROAD-Project/OpenROAD-review/.github/workflows/pr-review.yml@main
    with:
      pr_number: ${{ github.event.pull_request.number }}
    secrets:
      GEMINI_API_KEY: ${{ secrets.GEMINI_API_KEY }}
```

Inputs: `pr_number` (required), `model`, `thinking`, `profile`, `post` (same
defaults as the action), plus `tool_repo` / `tool_ref` to pin a fork or a tag
of OpenROAD-review. Secrets: `GEMINI_API_KEY`, `ANTHROPIC_API_KEY`,
`OPENAI_API_KEY`, and `OPENROAD_REVIEW_TOKEN` (read access to the tool repo
while it is private). The workflow uploads `review.md` and `findings.json` as
an artifact and cancels a stale run when the PR is pushed again.

## While the repository is private

GitHub lets other repositories use a private repository's actions and reusable
workflows only when it is shared: in OpenROAD-review's **Settings → Actions →
General → Access**, choose "Accessible from repositories in the
'The-OpenROAD-Project' organization". Callers outside the organization need the
repository to be public.

## Fork PRs (`pull_request_target`)

GitHub withholds secrets on `pull_request` events from forks. To review fork
PRs, use `pull_request_target` with a maintainer gate (a label or a trusted
author association) so spam PRs cannot spend API credit:

```yaml
on:
  pull_request_target:
    types: [labeled]

jobs:
  review:
    if: github.event.label.name == 'ai-review'
    uses: The-OpenROAD-Project/OpenROAD-review/.github/workflows/pr-review.yml@main
    with:
      pr_number: ${{ github.event.pull_request.number }}
    secrets:
      GEMINI_API_KEY: ${{ secrets.GEMINI_API_KEY }}
```

## Security model in CI

- **Read-only tools only:** the reviewer never gets shell execution or file
  writes in CI (`--allow-exec` is hard-blocked whenever `CI` or
  `GITHUB_ACTIONS` is set).
- **No untrusted code execution:** dependencies are installed only for
  OpenROAD-review itself, never for the PR checkout.
- **Trusted base instructions:** in-repo `AGENTS.md`, `CLAUDE.md`, `REVIEW.md`,
  and `.agents/skills/*` are read from the `base` commit, so a PR cannot inject
  review instructions by editing them on `head`.
- **Non-blocking comments:** `--post` always submits `event: "COMMENT"`, never
  `APPROVE` or `REQUEST_CHANGES`.
