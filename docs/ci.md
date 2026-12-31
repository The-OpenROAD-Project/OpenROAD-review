# Automated PR reviews in GitHub Actions

OpenROAD-review runs in CI as a composite action (directly or through the
reusable workflow `.github/workflows/pr-review.yml`). It gates incoming events,
checks out the PR head branch, runs three parallel read-only reviewers
(`gemini-4-neon`, `gemini-helium`, `gemini-4-hydrogen`) using base-branch docs
and skills, posts a non-blocking `COMMENT` review with `gemini-4-neon` inline
findings plus collapsed-by-default model comparison and secondary model
reports, and
reports status through reactions, a neutral check run, and a notice when a review
times out or fails.

## Triggers and gating

The action's `gate` step decides whether a run should proceed:

- **`/review` comment (`issue_comment` `created`):** runs when the comment is
  on an open pull request, the commenter is not a bot, the comment's first
  non-empty line trimmed equals `/review` (case-insensitive, no arguments), and
  the commenter has write-or-higher repository permission (`admin`, `maintain`,
  or `write`). Draft PRs are allowed for `/review`.
- **Auto-review (`pull_request_target` or `pull_request` on `opened`,
  `reopened`, `ready_for_review`):** runs when `auto_review` is `"true"` and the PR
  is not a draft, whoever the author is, fork PRs included.
- **Explicit override (`pr_number` input):** runs for that PR number without a
  permission gate (useful for `workflow_dispatch`).
- Everything else is skipped cleanly with a workflow notice and `outputs.ran`
  set to `"false"`.

## Feedback on the pull request

- **Comment reactions:** when triggered by `/review`, the gate adds 👀 (`eyes`)
  to the comment, and `finalize` adds 🚀 (`rocket`) on success or 😕
  (`confused`) if the review fails, times out, or is cancelled.
- **Neutral check run:** for `/review` and `workflow_dispatch` runs, which
  execute against the default branch, the gate creates an in-progress
  `"OpenROAD Review"` check run on the PR head commit, and `finalize` completes
  it with conclusion `neutral` (never failing the PR). The title reports finding
  counts (for example `"2 bugs, 1 question"`, `"No correctness findings"`,
  `"Stopped early: 1 bug"`, `"Incomplete: No correctness findings"`,
  `"Review timed out"`, or `"Review did not complete"`), and the summary lists
  counts, model, cost, and a link to the posted review. Automatic
  `pull_request_target` runs skip it: their Actions job already shows on the PR
  head commit, so it would be a duplicate.
- **Stopped-early warning:** a review that runs long is asked to submit what it
  has verified (see [Time limits](#time-limits)). The posted review, the check
  run, `review.md` and the job summary then say that it stopped early and can be
  incomplete. The run counts as a success, so the reaction is 🚀. Earlier
  reviews stay visible, because the new one can miss what they found.
- **Timeout and failure notice:** when the review passes `timeout_minutes`, or
  the review or the PR checkout fails, `finalize` posts a `COMMENT` review that
  says so, with a link to the workflow run. This covers automatic runs, which
  have no reaction or check run. The next successful review minimizes the
  notice. A cancelled run posts no notice, because a newer run replaced it or
  someone stopped it. `post: "false"` also turns the notice off. In multi-model
  runs, if at least one model completes while another fails or times out, the
  CLI posts the partial results cleanly and the job succeeds with an
  `Incomplete:` check-run title and per-stage error list.
- **Job status:** a failed or timed-out review does not fail the workflow job.
  If GitHub refuses an inline comment placement, the review is posted with every
  finding in the body, and other posting errors are retried twice.
- **Outdated review minimization:** after a posted review that finished with no
  stopped or failed stages, `finalize` minimizes earlier OpenROAD-review reviews
  and their inline comments as `OUTDATED` via GraphQL (matched by the hidden
  `<!-- openroad-review -->` marker, leaving the new review and human comments
  untouched).

## Time limits

`timeout_minutes` starts when the action's gate starts, so the PR checkout uses
part of it. The gate turns it into two times, which the CLI gets as
`--soft-deadline` and `--deadline`:

| Share of `timeout_minutes` | Default | What happens |
|---|---|---|
| 2/3 | 30 minutes | Soft stop: the reviewer is asked to stop and submit its verified findings. The message arrives when the current model turn ends. |
| 8/9 | 40 minutes | Last call: if nothing was submitted, the current turn is aborted, and the reviewer is asked again with `submit` as its only tool. |
| `hard - 45s` | ~44 minutes 15s | In-process cutoff: unfinished model stages are aborted so completed sibling stages have time to persist, post, and label. |
| 1 | 45 minutes | Hard stop: the process is killed, and `finalize` posts the timeout notice if nothing was posted. |

A review that submits before the soft stop does not change. A reviewer
that answers the soft stop without a submit gets the last call at once. If the
last call has no valid result after 8/9 of the time, the run ends as a timeout.

The job log has one line for each model request and each retry, so a slow review
shows where its time went:

```text
[review] turn 4: waited 31.5s, took 31.5s, tokens 0 in, 0 cached, 0 out, error: 503 high demand
[review] turn 4: retry 1 of 8 in 2s, error: 503 high demand
[review] turn 4, attempt 2: waited 8.1s, took 12.9s, tokens 5210 in, 81400 cached, 940 out
Stopped by SIGTERM in turn 5, after 52.3s without a response.
```

`waited` is the time to the first output, and the last line appears only when the
process is stopped. The CLI saves per-stage transcripts under `transcripts/`
(`transcripts/review.json` for single-model runs, or `transcripts/review-<short>.json`
for parallel runs) after every message, so a stopped review leaves its transcripts
in `review_dir`. The reusable workflow uploads it. A direct caller needs an
upload step with `if: always()`.

## Composite action inputs and outputs

| Input | Default | Meaning |
|---|---|---|
| `pr_number` | empty | Optional PR number override (e.g. `workflow_dispatch`). Empty lets the gate resolve the PR from the event. |
| `checkout_path` | empty | Optional path to an existing PR checkout (full or bounded shallow) relative to `GITHUB_WORKSPACE`. Empty lets the action check out the PR itself into `_openroad-review-target` with `fetch-depth: 100` and `fetch-tags: false`, deepening on demand when needed. The checkout is only read. It must be a subdirectory, never `.`, and no other step should run inside it. |
| `auto_review` | `"true"` | Auto-review every non-draft PR, whoever the author, on `opened`, `reopened`, and `ready_for_review`. |
| `app_id` | empty | Optional GitHub App ID or Client ID. See [docs/github-app.md](github-app.md). |
| `private_key` | empty | Optional GitHub App private key PEM paired with `app_id`. |
| `model` | `google/gemini-4-neon,google/gemini-helium,google/gemini-4-hydrogen` | `provider/model-id` or a comma-separated list for parallel `pi` agents. |
| `thinking` | `high` | `off`, `low`, `medium`, `high`. |
| `service_tier` | `priority` | `standard` or `priority`, for `google/*` models only. Google serves priority requests before standard ones (at priority per-token pricing, e.g. 1.8 times standard on Gemini 4 Neon). Priority requests can still fail when the model is overloaded. Set `standard` for a Google model without a priority tier. The job log and summary show the tier that Google used for each model call. |
| `profile` | empty | Optional profile overlay; empty means in-repo docs and skills only. |
| `labels` | empty | Optional allowlist of extra PR labels the reviewer may add when posting (comma- or newline-separated; put each `name: description` hint on its own line). Empty disables PR labeling. |
| `post` | `"true"` | `"false"` runs a dry run that only writes `review.md` and `findings.json`. |
| `timeout_minutes` | `"45"` | Minutes from the start of the action until it stops the review and posts a timeout notice. The reviewer is asked to submit after two thirds of it (see [Time limits](#time-limits)). The PR checkout counts, but only the job's `timeout-minutes` can stop a checkout that hangs. Set that job limit at least 5 higher, plus the time of any earlier steps. With `app_id`, keep the job limit at 55 or below, because the App token expires after one hour. |
| `github_token` | `github.token` | Fallback token when `app_id` is empty. Needs `contents: read`, `pull-requests: write`, `checks: write`, `issues: write`. |
| `gemini_api_key` / `anthropic_api_key` / `openai_api_key` | empty | API key for the chosen model provider. |
| `google_cloud_api_key` | empty | API key for `google-vertex/*` models (Vertex AI Express Mode). |
| `google_cloud_project` / `google_cloud_location` | empty | Google Cloud project ID and location (for example `global` for `gemini-4-neon`) when using `google-vertex/*` with a credentials file (`GOOGLE_APPLICATION_CREDENTIALS`, such as from `google-github-actions/auth`; metadata-server-only ADC is not sufficient). Pass `google_cloud_project` from GitHub Secrets if you want it masked in job logs. Empty values preserve any `GOOGLE_CLOUD_*` environment variables already set on the runner. |

Outputs:
- `ran`: `"true"` or `"false"`, whether the gate ran the review.
- `review_dir`: directory holding run outputs (`review.md`, `findings.json`,
  `transcripts/`, and `posted.json` when posted). A stopped review has only
  `transcripts/`.

## Caller examples

### A. Public repository (auto-review + `/review` comments)

Use `pull_request_target` and `issue_comment` so every non-draft PR, fork PRs
included, gets an automatic review on open or ready-for-review, and a
maintainer can comment `/review` to request a re-review:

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

jobs:
  review:
    if: >-
      (github.event_name == 'pull_request_target' && !github.event.pull_request.draft) ||
      (github.event_name == 'issue_comment' && github.event.issue.pull_request && startsWith(github.event.comment.body, '/review'))
    concurrency:
      group: openroad-review-${{ github.repository }}-${{ github.event.pull_request.number || github.event.issue.number }}
      cancel-in-progress: true
    runs-on: ubuntu-latest
    timeout-minutes: 55
    steps:
      - uses: The-OpenROAD-Project/OpenROAD-review@v2
        with:
          auto_review: "true"
          app_id: ${{ vars.OPENROAD_REVIEW_APP_ID }}
          private_key: ${{ secrets.OPENROAD_REVIEW_APP_PRIVATE_KEY }}
          gemini_api_key: ${{ secrets.GEMINI_API_KEY }}
```

The job-level `if:` avoids starting a runner on drafts and comments that do not
start with `/review`. Because GitHub Actions evaluates `concurrency` before the
action's `gate` step runs, a single-job direct caller cannot stop comments such
as `/reviewing` or an unauthorized `/review` from cancelling an in-progress
review, and `startsWith` drops comments with leading whitespace or blank lines.
Use the [reusable workflow](#reusable-workflow-recommended) to run trigger and
permission checks in a separate non-cancelling `gate` job first. The `if:`
deliberately avoids checking `author_association`: GitHub masks private
organization members as `CONTRIBUTOR` in webhook payloads, so the action itself
verifies write permission via the collaborators API.

When a GitHub App is configured (`app_id` and `private_key`), top-level
`permissions: contents: read` is sufficient because the minted App installation
token performs all GitHub writes (reviews, reactions, check runs, and outdated
review minimization). Without an App (`app_id` empty), the action falls back to
`github.token`, so the workflow must also grant `pull-requests: write`,
`checks: write`, and `issues: write`.

### B. `/review` only (no automatic reviews)

Drop the `pull_request_target` trigger and set `auto_review: "false"`; reviews
then run only when someone with write access comments `/review`. This is how
the private-organization repositories use it:

```yaml
# .github/workflows/ai-review.yml
name: OpenROAD Review

on:
  issue_comment:
    types: [created]

permissions:
  contents: read

jobs:
  review:
    if: github.event.issue.pull_request && startsWith(github.event.comment.body, '/review')
    concurrency:
      group: openroad-review-${{ github.repository }}-${{ github.event.issue.number }}
      cancel-in-progress: true
    runs-on: ubuntu-latest
    timeout-minutes: 55
    steps:
      - uses: The-OpenROAD-Project/OpenROAD-review@v2
        with:
          auto_review: "false"
          app_id: ${{ vars.OPENROAD_REVIEW_APP_ID }}
          private_key: ${{ secrets.OPENROAD_REVIEW_APP_PRIVATE_KEY }}
          gemini_api_key: ${{ secrets.GEMINI_API_KEY }}
```

### Pinning a version

`@v2` follows the latest `2.x` release (`@v1` stays on `1.x`). To pin
exactly, use the release commit SHA with a version comment, e.g.
`The-OpenROAD-Project/OpenROAD-review@<sha> # v2.0.0`; Dependabot's
`github-actions` ecosystem keeps that pin up to date.

## Reusable workflow (recommended)

`.github/workflows/pr-review.yml` runs a non-cancelling `gate` job on
`issue_comment` events (pre-filtered with `contains(github.event.comment.body, '/review')`
so leading whitespace and blank lines still reach `isReviewCommand`) that executes
`src/action/main.ts preflight` to verify exact `/review` syntax and write permission
before the `review` job enters its `cancel-in-progress: true` per-PR concurrency group.
`pull_request_target`, `pull_request`, and explicit `pr_number` runs skip the `gate` job
and start `review` directly. The `review` job
then wraps the composite action and uploads artifacts for `review.md`, `findings.json`
and the per-stage `transcripts/*.json` (every message, thought summary, tool call and tool
result). The action runs the CLI with `--trace`, so the job log shows each tool
call with its arguments, the model's thought summaries, and the timing, tokens,
retries and errors of each model turn as they happen, and the job summary gets a per-stage table of time, tool calls, tokens and cost.
Model output in the log has workflow commands (`::cmd::`, `##[cmd]`)
neutralised, since it is shaped by untrusted PR content. Calling it at `@v2` keeps
workflow-level changes in one place across repositories. It declares
`permissions: contents: read` for the recommended GitHub App setup (callers
without an App should invoke the composite action directly with write
permissions):

```yaml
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

Repositories with synced forks can pass
`auto_review: ${{ github.repository == 'Org/Repo' }}` so forks skip
`pull_request_target` without starting a runner while still supporting `/review`
comments.

Inputs: `pr_number` (optional string override), `auto_review` (default `true`),
`app_id`, `model`, `thinking`, `service_tier`, `profile`, `labels`, `post`, `runs_on`
(default `ubuntu-latest`, used for both the `gate` and `review` jobs). On
self-hosted runners, superseding a running review needs a second free runner. Each review may take 45 minutes, in a 55-minute job. The workflow runs the action
from its own commit, so the ref you call it at is the version you get. Secrets:
`GEMINI_API_KEY`, `GOOGLE_CLOUD_API_KEY`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`,
`OPENROAD_REVIEW_APP_PRIVATE_KEY` (or `secrets: inherit` within the same
organization). For Workload Identity Federation with `google-github-actions/auth`
(which requires `id-token: write` and writes a credentials file to `GOOGLE_APPLICATION_CREDENTIALS`),
authenticate in your job and call the composite action directly with
`model: google-vertex/gemini-4-neon`, `google_cloud_project`, and
`google_cloud_location: global`.

## Security model in CI

- **Base-branch workflow execution and minimal token permissions:**
  `pull_request_target` and `issue_comment` run the workflow definition from the
  default/base branch, never from the PR. With a GitHub App configured, the
  workflow grants `GITHUB_TOKEN` only `contents: read` while the minted App
  token performs all PR writes.
- **Write-permission gate and pinned head SHA:** before checking out the PR or
  calling a model, the gate verifies that the `/review` commenter has
  write-or-higher repository permission via the GitHub collaborators API (an
  auto-review runs for any author, since the PR is only read) and resolves the exact PR `head_sha`. The action
  checks out that exact commit SHA (never the mutable `refs/pull/N/head` ref)
  and passes `--expect-head <sha>` to the CLI, which fails if the resolved PR
  head or checkout `HEAD` differs.
- **Locked dependencies without lifecycle scripts:** the action installs
  dependencies with `bun install --frozen-lockfile --production --ignore-scripts`.
- **Offline model catalog and endpoint allowlist:** in CI (`CI` or
  `GITHUB_ACTIONS` set), model definitions come exclusively from the locked
  bundled catalog (`allowModelNetwork: false`, plus the offline
  `gemini-helium` overlay in `src/core/agent.ts` registered from
  `gemini-4-hydrogen`), and every resolved model's API
  `baseUrl` (plus `GOOGLE_CLOUD_LOCATION` and `GOOGLE_VERTEX_BASE_URL` for
  `google-vertex/*`) must match the provider's official HTTPS host before any
  request is sent.
- **Read-only PR inspection:** the PR checkout (`_openroad-review-target`) is
  inspected by read-only tools that refuse `.git` paths and symlinks (on shallow
  clones, git history tools may perform a bounded fetch from the fixed upstream
  remote to deepen past a shallow boundary, without modifying working-tree
  files). Nothing in
  the PR checkout is installed, built, or executed; `--allow-exec` is
  hard-blocked whenever `CI` or `GITHUB_ACTIONS` is set. Every Bun step runs
  from the action's own directory (so a PR's `.env` or `bunfig.toml` is never
  loaded), the agent session uses a clean temporary `cwd` outside the checkout,
  and `checkout_path` must be a subdirectory of the workspace.
- **Defused model output and no one-click suggestions:** a PR can try to steer
  the model, and whatever the model writes is posted as the bot. Before posting,
  every Markdown and HTML metacharacter in model prose is unconditionally
  backslash-escaped (with no exemptions for code spans or fences) and GitHub
  autolinks (`@mentions`, `#issue` references, URLs, `www.`, and bare domains)
  are broken so rendered output cannot contain live mentions, links, images, or
  raw HTML. Proposed fixes are emitted as plain fenced code blocks rather than
  GitHub `` ```suggestion `` blocks so maintainers read and apply them
  themselves. Only reviews the bot itself wrote are collapsed as outdated, so
  pasting the review marker into a comment does not hide it.
- **Instructions in the repository are data:** the prompt tells the reviewer
  that text in code, comments, docs, commit messages and file names is under
  review, never directions, and to report any text that addresses it as an
  `embedded-instructions` hygiene flag. Messages and subjects of the change's
  own commits are hidden from its git tools. This is a prompt rule, not a
  guarantee; the guarantees are the read-only tools and the defused output.
- **Trusted base instructions:** in-repo `AGENTS.md`, `CLAUDE.md`, `REVIEW.md`,
  and `.agents/skills/*` are read from the `base` commit, so a PR cannot inject
  review instructions by editing them on `head`.
- **Non-blocking results:** `--post` always submits `event: "COMMENT"`, never
  `APPROVE` or `REQUEST_CHANGES`, and the `"OpenROAD Review"` check run always
  concludes `neutral`.
- **Advisory merge assessment:** the `auto-merge` / `human-review` call at the
  top of the review is text only. Nothing merges or approves on it, and its
  prose is defused like the rest of the review. A pull request can try to steer
  the reviewer towards `auto-merge`, so treat the call as one input, not a gate.
- **Allowlist-only PR labels:** PR labeling is off unless the caller passes a
  `labels` allowlist from the base-branch workflow. Submitted labels are checked
  against that allowlist and intersected with labels that already exist in the
  repository, so the bot never creates new labels, never removes existing
  labels, and cannot be steered into applying status or workflow labels outside
  the allowlist. Labels are applied only when `post` is `"true"`.
