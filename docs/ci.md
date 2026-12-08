# Automated PR reviews in GitHub Actions

OpenROAD-review runs in CI as a composite action (directly or through the
reusable workflow `.github/workflows/pr-review.yml`). It gates incoming events,
checks out the PR head branch, runs the read-only solo reviewer using base-branch
docs and skills, posts a non-blocking `COMMENT` review with inline findings, and
reports status through reactions and a neutral check run.

## Triggers and gating

The action's `gate` step decides whether a run should proceed:

- **`/review` comment (`issue_comment` `created`):** runs when the comment is
  on an open pull request, the commenter is not a bot, the comment's first
  non-empty line trimmed equals `/review` (case-insensitive, no arguments), and
  the commenter has write-or-higher repository permission (`admin`, `maintain`,
  or `write`). Draft PRs are allowed for `/review`.
- **Auto-review (`pull_request_target` or `pull_request` on `opened`,
  `reopened`, `ready_for_review`):** runs when `auto_review` is `"true"`, the PR
  is not a draft, and the PR author has write-or-higher repository permission.
- **Explicit override (`pr_number` input):** runs for that PR number without a
  permission gate (useful for `workflow_dispatch`).
- Everything else is skipped cleanly with a workflow notice and `outputs.ran`
  set to `"false"`.

## Feedback on the pull request

- **Comment reactions:** when triggered by `/review`, the gate adds 👀 (`eyes`)
  to the comment, and `finalize` adds 🚀 (`rocket`) on success or 😕
  (`confused`) if the review fails or is cancelled.
- **Neutral check run:** the gate creates an in-progress `"OpenROAD Review"`
  check run on the PR head commit, and `finalize` completes it with conclusion
  `neutral` (never failing the PR). The title reports finding counts (for
  example `"2 bugs, 1 question"`, `"No correctness findings"`, or
  `"Review did not complete"`), and the summary lists counts, model, cost, and a
  link to the posted review.
- **Outdated review minimization:** after a successful posted review, `finalize`
  minimizes earlier OpenROAD-review reviews and their inline comments as
  `OUTDATED` via GraphQL (matched by the hidden `<!-- openroad-review -->`
  marker, leaving the new review and human comments untouched).

## Composite action inputs and outputs

| Input | Default | Meaning |
|---|---|---|
| `pr_number` | empty | Optional PR number override (e.g. `workflow_dispatch`). Empty lets the gate resolve the PR from the event. |
| `checkout_path` | empty | Optional path to an existing `fetch-depth: 0` PR checkout relative to `GITHUB_WORKSPACE`. Empty lets the action check out the PR itself into `_openroad-review-target`. |
| `auto_review` | `"true"` | Auto-review non-draft PRs from write-access authors on `opened`, `reopened`, and `ready_for_review`. |
| `app_id` | empty | Optional GitHub App ID or Client ID. See [docs/github-app.md](github-app.md). |
| `private_key` | empty | Optional GitHub App private key PEM paired with `app_id`. |
| `model` | `google/gemini-4-neon` | `provider/model-id`. |
| `thinking` | `high` | `off`, `low`, `medium`, `high`. |
| `profile` | empty | Optional profile overlay; empty means in-repo docs and skills only. |
| `post` | `"true"` | `"false"` runs a dry run that only writes `review.md` and `findings.json`. |
| `github_token` | `github.token` | Fallback token when `app_id` is empty. Needs `contents: read`, `pull-requests: write`, `checks: write`, `issues: write`. |
| `gemini_api_key` / `anthropic_api_key` / `openai_api_key` | empty | API key for the chosen model provider. |

Outputs:
- `ran`: `"true"` or `"false"`, whether the gate ran the review.
- `review_dir`: directory holding run outputs (`review.md`, `findings.json`,
  and `posted.json` when posted).

## Caller examples

### A. Public repository (auto-review + `/review` comments)

Use `pull_request_target` and `issue_comment` so fork PRs can also be reviewed
when a maintainer comments `/review`, while trusted authors get automatic
reviews on open or ready-for-review:

```yaml
# .github/workflows/ai-review.yml
name: OpenROAD Review

on:
  pull_request_target:
    types: [opened, reopened, ready_for_review]
  issue_comment:
    types: [created]

permissions:
  contents: read
  pull-requests: write
  checks: write
  issues: write

jobs:
  review:
    if: >-
      github.event_name != 'issue_comment' ||
      (github.event.issue.pull_request && startsWith(github.event.comment.body, '/review'))
    concurrency:
      group: openroad-review-${{ github.repository }}-${{ github.event.pull_request.number || github.event.issue.number }}
      cancel-in-progress: true
    runs-on: ubuntu-latest
    timeout-minutes: 30
    steps:
      - uses: The-OpenROAD-Project/OpenROAD-review@main
        with:
          auto_review: "true"
          app_id: ${{ vars.OPENROAD_REVIEW_APP_ID }}
          private_key: ${{ secrets.OPENROAD_REVIEW_APP_PRIVATE_KEY }}
          gemini_api_key: ${{ secrets.GEMINI_API_KEY }}
```

The job-level `if:` ensures unrelated PR or issue comments never start a job or
cancel an in-progress review in the same concurrency group.

### B. Private-organization repository (`/review` only, cross-org App checkout)

When a repository in another organization (such as
`The-OpenROAD-Project-private`) runs OpenROAD-review while the tool repo is
private or in `The-OpenROAD-Project`, mint an App token scoped to
`The-OpenROAD-Project/OpenROAD-review` to check out the action, then invoke
`./_openroad-review` with `app_id` and `private_key` (or pass a second App token
minted for the current repository via `github_token`):

```yaml
# .github/workflows/ai-review.yml
name: OpenROAD Review

on:
  issue_comment:
    types: [created]

permissions:
  contents: read
  pull-requests: write
  checks: write
  issues: write

jobs:
  review:
    if: >-
      github.event_name != 'issue_comment' ||
      (github.event.issue.pull_request && startsWith(github.event.comment.body, '/review'))
    concurrency:
      group: openroad-review-${{ github.repository }}-${{ github.event.pull_request.number || github.event.issue.number }}
      cancel-in-progress: true
    runs-on: ubuntu-latest
    timeout-minutes: 30
    steps:
      - name: Create token for OpenROAD-review checkout
        id: tool-token
        uses: actions/create-github-app-token@f418cff399f7aef4c2f0ad47e25ca7a6abbdd6fc # v3.4.0
        with:
          client-id: ${{ vars.OPENROAD_REVIEW_APP_ID }}
          private-key: ${{ secrets.OPENROAD_REVIEW_APP_PRIVATE_KEY }}
          owner: The-OpenROAD-Project
          repositories: OpenROAD-review

      - name: Check out OpenROAD-review
        uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          repository: The-OpenROAD-Project/OpenROAD-review
          ref: main
          token: ${{ steps.tool-token.outputs.token }}
          path: _openroad-review

      - name: Review
        uses: ./_openroad-review
        with:
          auto_review: "false"
          app_id: ${{ vars.OPENROAD_REVIEW_APP_ID }}
          private_key: ${{ secrets.OPENROAD_REVIEW_APP_PRIVATE_KEY }}
          gemini_api_key: ${{ secrets.GEMINI_API_KEY }}
```

## Reusable workflow

`.github/workflows/pr-review.yml` wraps the composite action with job-level
comment filtering, per-PR concurrency, and artifact upload for `review.md` and
`findings.json`:

```yaml
jobs:
  review:
    uses: The-OpenROAD-Project/OpenROAD-review/.github/workflows/pr-review.yml@main
    with:
      auto_review: true
      app_id: ${{ vars.OPENROAD_REVIEW_APP_ID }}
    secrets:
      GEMINI_API_KEY: ${{ secrets.GEMINI_API_KEY }}
      OPENROAD_REVIEW_APP_PRIVATE_KEY: ${{ secrets.OPENROAD_REVIEW_APP_PRIVATE_KEY }}
```

Inputs: `pr_number` (optional string override), `auto_review` (default `true`),
`app_id`, `model`, `thinking`, `profile`, `post`, `tool_repo`, `tool_ref`.
Secrets: `GEMINI_API_KEY`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`,
`OPENROAD_REVIEW_TOKEN`, `OPENROAD_REVIEW_APP_PRIVATE_KEY`.

## Security model in CI

- **Base-branch workflow execution:** `pull_request_target` and `issue_comment`
  run the workflow definition from the default/base branch, never from the PR.
- **Write-permission gate:** before checking out the PR or calling a model, the
  gate verifies that the `/review` commenter (or auto-reviewed PR author) has
  write-or-higher repository permission via the GitHub collaborators API.
- **Read-only PR inspection:** the PR checkout (`_openroad-review-target`) is
  only read by read-only tools. Nothing in the PR checkout is installed, built,
  or executed; `--allow-exec` is hard-blocked whenever `CI` or `GITHUB_ACTIONS`
  is set.
- **Trusted base instructions:** in-repo `AGENTS.md`, `CLAUDE.md`, `REVIEW.md`,
  and `.agents/skills/*` are read from the `base` commit, so a PR cannot inject
  review instructions by editing them on `head`.
- **Non-blocking results:** `--post` always submits `event: "COMMENT"`, never
  `APPROVE` or `REQUEST_CHANGES`, and the `"OpenROAD Review"` check run always
  concludes `neutral`.
