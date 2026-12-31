# Working on OpenROAD-review

OpenROAD-review (`openroad-review`) is a Bun + TypeScript CLI that runs solo
AI code reviewer sessions over a checked-out branch (three parallel sessions on
the pi agent SDK by default, with single-reviewer agy kept as a benchmarking
option). It writes a draft by default and posts to GitHub only when `--post`
is explicitly passed.

Read first: [README.md](README.md) (what it does), [docs/design.md](docs/design.md)
(why it is built this way), [docs/profile-format.md](docs/profile-format.md) and
[docs/benchmark-format.md](docs/benchmark-format.md).

## Never

- Post, comment, or write to GitHub unless `--post` is explicitly passed, and
  never submit `APPROVE` or `REQUEST_CHANGES` (always `event: "COMMENT"`).
- Enable write or execution tools by default or in CI. `--allow-exec` is
  strictly local-only and must remain hard-blocked when `CI` or
  `GITHUB_ACTIONS` is set.
- Load in-repo review docs or skills from `head` by default. They must be read
  from `base` unless `--trust-head-docs` is explicitly requested locally, so an
  untrusted PR cannot inject review instructions.
- Put repo-specific knowledge in `src/core/`. The engine holds universal
  procedure; project knowledge lives in each target repository's own docs and
  skills (or an optional `--profile` overlay).
- Name a specific benchmark bug in a profile or prompt. It inflates recall
  without improving reviews. Describe bug classes and code shapes instead.
- Use a shell to run git or `gh`. Spawn with argument arrays (`src/source/git.ts`,
  `src/source/github-post.ts`), so the tool behaves the same on Windows and Linux.

## Changing prompts or profiles

A prompt or profile change is judged by `openroad-review bench` at the same model,
before and after. Report the recall change and a hand-labelled precision sample
in the PR. The profile fingerprint in each report identifies the prompt set.

## Check

```sh
bun run check        # tsc + bun test; the review test runs on a scripted fake model
```

Commit messages and docs: no AI attribution, and docs describe the present.

## Changes and releases

The `version` field in [package.json](package.json) sets the release version `X.Y.Z`.
Callers that use `The-OpenROAD-Project/OpenROAD-review@vX` follow the major tag for `X`.
Moving that tag changes what runs in every repository that uses it.

- Changes to `main` require a pull request with a green `check`.
  Direct pushes and force pushes are blocked.
- Only repository admins can create, move or delete `v*` tags.
- For breaking changes to inputs or behavior, bump the major version and create a new major tag.
  Leave the previous major tag in place.

To release, merge a PR that bumps `version` in `package.json`.
Create the annotated tag `vX.Y.Z` on the merged commit and point the matching major tag `vX` at it.
Push both tags and create a GitHub release with notes.
