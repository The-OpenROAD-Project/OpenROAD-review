# Working on or-review

or-review is a Bun + TypeScript CLI that runs a multi-agent AI review of an
OpenROAD change on the pi agent SDK and writes a draft for a human reviewer.
This file is for contributors, people and coding agents alike.

Read first: [README.md](README.md) (what it does), [docs/design.md](docs/design.md)
(why it is built this way), [docs/profile-format.md](docs/profile-format.md) and
[docs/benchmark-format.md](docs/benchmark-format.md) (the two data contracts).

## Never

- Make the tool post, comment or write to GitHub or any remote. It produces a
  draft; a person decides what to post.
- Give review agents a tool that writes, runs commands or reaches the network.
  Their tools are the read-only ones in `src/core/tools.ts`.
- Show PR titles, bodies or the change's commit messages to any stage except the
  goal lane, and there only inside `<untrusted_pr_text>`.
- Put OpenROAD-specific knowledge in `src/core/`. The engine holds universal
  procedure; `profiles/<name>/` holds everything about one codebase.
- Name a specific benchmark bug in a profile or prompt. It inflates recall
  without improving reviews. Describe bug classes and code shapes instead.
- Use a shell to run git or other tools. Spawn with argument arrays (`src/source/git.ts`),
  so the tool behaves the same on Windows and Linux.

## Changing prompts or profiles

A prompt or profile change is judged by `or-review bench` at the same model,
before and after. Report the recall change and a hand-labelled precision sample
in the PR. The profile fingerprint in each report identifies the prompt set.

## Check

```sh
bun run check        # tsc + bun test; the pipeline test runs on a scripted fake model
```

Commit messages and docs: no AI attribution, and docs describe the present.
