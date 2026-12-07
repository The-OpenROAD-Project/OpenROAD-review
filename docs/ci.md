# Automated PR reviews in GitHub Actions

`or-review` ships a reusable workflow at `.github/workflows/pr-review.yml`. Any
repository can call it to run read-only solo AI reviews on pull requests and
post inline `COMMENT` reviews.

## Basic caller workflow (same-repo PRs)

Add `.github/workflows/ai-review.yml` in the target repository:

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
    uses: The-OpenROAD-Project-private/or-review/.github/workflows/pr-review.yml@main
    with:
      pr_number: ${{ github.event.pull_request.number }}
      model: google/gemini-4-neon
      thinking: high
      post: true
    secrets:
      GEMINI_API_KEY: ${{ secrets.GEMINI_API_KEY }}
      OR_REVIEW_REPO_TOKEN: ${{ secrets.OR_REVIEW_REPO_TOKEN }}
```

For dry-run rollouts (inspecting `review.md` and `findings.json` in workflow
artifacts without posting to the PR), set `post: false`.

## Fork PRs (`pull_request_target`)

GitHub withholds secrets on `pull_request` events from forks. To review fork
PRs, use `pull_request_target` with a maintainer gate (such as a label or
trusted author association) so spam PRs cannot burn API credits:

```yaml
on:
  pull_request_target:
    types: [labeled]

jobs:
  review:
    if: github.event.label.name == 'ai-review'
    uses: The-OpenROAD-Project-private/or-review/.github/workflows/pr-review.yml@main
    with:
      pr_number: ${{ github.event.pull_request.number }}
    secrets:
      GEMINI_API_KEY: ${{ secrets.GEMINI_API_KEY }}
      OR_REVIEW_REPO_TOKEN: ${{ secrets.OR_REVIEW_REPO_TOKEN }}
```

### Security model in CI

- **Read-only tools only:** `or-review` never enables shell execution or file
  writes in CI (`--allow-exec` is hard-blocked whenever `CI` or
  `GITHUB_ACTIONS` is set).
- **No untrusted code execution:** the workflow only installs dependencies
  inside `_or-review` (the trusted tool repository), never inside `_target`.
- **Trusted base instructions:** in-repo `AGENTS.md`, `CLAUDE.md`, `REVIEW.md`,
  and `.agents/skills/*` are read from the `base` commit, so a fork PR cannot
  inject review instructions by editing them on `head`.
- **Non-blocking comments:** `--post` always submits `event: "COMMENT"`, never
  `APPROVE` or `REQUEST_CHANGES`.
