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

Each stage is one `agy -p` run of Google's Antigravity CLI (`src/core/agy.ts`),
set up to match what pi's agents can do:

| | pi | agy |
|---|---|---|
| Read code at head and base | `read_file`, `grep`, `find_files`, `list_dir` on git objects | `view_file`, `grep_search`, `find_by_name`, `list_dir` on two checkouts |
| History | `git_log`, `git_show`, `git_blame` | `git log/show/diff/blame/grep` in the terminal, nothing else |
| The change's commit messages | hidden outside the goal lane | hidden: the head checkout is a synthetic commit |
| Write, run, network | none | none, except agy's web tools (see below) |
| Billing | `GEMINI_API_KEY` | `GEMINI_API_KEY` (`modelProvider: "gemini"`) |

- **Checkouts.** The engine checks out base and a synthetic head commit (head's
  tree on top of base, message "Change under review") as two detached worktrees in
  the temp dir. Head is agy's workspace and base is added with `--add-dir`. Both are
  removed after the review.
- **Git.** One permission rule, `command(regex:…)` from `src/core/agy-git.ts`,
  allows `git log|show|diff|blame|grep` with an allow-list of options. Options that
  write files or run programs (`--output`, `-O`, `--ext-diff`, `--textconv`) don't
  match, nor do options that reach past the two revisions (`--all`, `--branches`).
  agy's own check refuses shell operators. `tests/agy-git.test.ts` holds the
  allowed and refused cases.
- **Refusals.** Headless agy can't ask for permission, so a command outside the
  rule ends the run with no output. The engine resumes the same conversation, quotes
  the refused command and what is allowed, and asks the agent to continue. A stage
  gets up to four such retries.
- **Web.** Bare tool names are not honoured as deny rules in agy 1.5.12, so agy can
  still use its web tools. The prompt says not to, and the per-tool counts show it if
  it does.
- **Task file.** The stage's prompt and task go in a file that agy is told to read,
  because Windows caps a command line at 32k characters and agy 1.5.12 does not read
  a plain-text prompt from stdin.
- **Structured result.** The result is enforced with `--json-schema`, read from the
  stream's `structured_output`, and validated against the same schema as pi's. A
  rejected result is sent back to the same conversation (`--conversation`), up to
  two times.
- **Model.** `google/gemini-4-neon` with `thinking: high` becomes agy's `gemini-4-neon-high`.
  Run `agy update` if `agy models` doesn't list it.
- **Billing and cost.** Both engines bill the Gemini API key. The reported cost is the
  token counts at the model's API list price, computed the same way for both. agy
  sends about 21k tokens of its own system prompt on every turn, and the runs so far
  show no cache reads.

## Solo mode

Solo is the baseline the pipeline has to beat. A single session receives every lane's
brief (core and profile lanes), the hygiene checks and the author's description, and
reports verified findings directly. There are no separate dismissal lists, verifier
or deep checks. Because solo includes the goal lane's job, it sees the author's
description, wrapped as untrusted. On agy it can also use agy's own subagents.
