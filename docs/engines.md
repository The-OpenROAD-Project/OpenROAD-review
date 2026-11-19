# Engines and modes

The pipeline's stages can run on two agent harnesses, in two modes. Every
combination produces the same `RunResult`, and the benchmark scores them the
same way: the judge always runs on pi with the judge model. That makes them
comparable on recall, tokens, tool calls, time and cost.

| | `--mode pipeline` (default) | `--mode solo` |
|---|---|---|
| `--engine pi` (default) | plan → lanes → verify → deep checks, each a pi session with our read-only git tools | one pi session with every lane's brief and the hygiene checks |
| `--engine agy` | the same stages and prompts, each run by `agy -p` | one `agy -p` run with every lane's brief and the hygiene checks |

```sh
or-review bench --only a,b,c --engine pi  --mode pipeline
or-review bench --only a,b,c --engine agy --mode pipeline
or-review bench --only a,b,c --engine agy --mode solo
or-review bench-compare ~/.or-review/bench/<run1> ~/.or-review/bench/<run2> ~/.or-review/bench/<run3>
```

`bench-compare` writes a table to `~/.or-review/bench/compare-<time>.md` and covers:

- recall
- findings per case
- cost per case and per hit
- wall time
- input, output, thinking and cache-read tokens
- tool calls in total and by tool
- failed stages
- a per-case breakdown

## pi

Each stage is a pi SDK session (`src/core/agent.ts`). Its tools are the eight
read-only tools in `src/core/tools.ts`, which read git objects, so nothing is
checked out. Results come back through a `submit` tool that is validated
against the stage's schema.

## agy

Each stage is one `agy -p` run of Google's Antigravity CLI (`src/core/agy.ts`):

- **Checkouts.** The engine checks out the change's head and base as two detached
  worktrees in the temp dir. Head is agy's workspace; base is added with `--add-dir`.
  Both are removed after the review.
- **Tools.** agy uses its own file tools (`view_file`, `grep_search`, `find_by_name`,
  `list_dir`). The terminal is denied (`permissions.deny: ["command(*)"]`): headless
  agy cannot ask for permission, so a command that is merely not allowed ends the run
  with no output, while a denied one is refused and the agent carries on.
- **What it can't do.** agy gets no git history (no log, blame or show), where pi's
  lanes have it. Bare tool names are not honoured as deny rules in agy 1.5.12, so agy
  can still use its web tools. The prompt says not to, and the per-tool counts show it
  if it does.
- **Task file.** The stage's prompt and task go in a file that agy is told to read,
  because Windows caps a command line at 32k characters and agy 1.5.12 does not read
  a plain-text prompt from stdin.
- **Structured result.** The result is enforced with `--json-schema`, read from the
  stream's `structured_output`, and validated against the same schema as pi's. A
  rejected result is sent back to the same conversation (`--conversation`), up to
  two times.
- **Model.** `google/gemini-4-neon` with `thinking: high` becomes agy's `gemini-4-neon-high`.
  Run `agy update` if `agy models` doesn't list it.
- **Billing.** agy bills through the signed-in Google account, not per token. The
  reported cost is the token counts at the model's API list price, computed the same
  way as for pi.

## Solo mode

Solo is the baseline the pipeline has to beat. A single session receives every lane's
brief (core and profile lanes), the hygiene checks and the author's description, and
reports verified findings directly. There are no separate dismissal lists, verifier
or deep checks. Because solo includes the goal lane's job, it sees the author's
description, wrapped as untrusted. On agy it can also use agy's own subagents.
