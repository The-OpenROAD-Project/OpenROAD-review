# or-review

A multi-agent AI code review for OpenROAD changes. Point it at a pull request,
a commit or a range. It runs a team of review agents over the code and writes a
**draft for the human reviewer**. It never posts to GitHub: you read the draft,
keep what holds up, and write the review yourself.

```
or-review 12345
```

A real run, on a 79-line psm commit:

```
Reviewing 20b29f92ee73..c227537787bd: 2 files, +43 −36; model google/gemini-4-neon
  ✓ plan (76.7s, 4 tool calls, $0.14)
  ✓ lane:implementation (262.4s, 23 tool calls, $1.11)
  ✓ lane:memory-numerics (291s, 22 tool calls, $1.02)
  ✓ lane:goal (292.9s, 29 tool calls, $1.50)
  ✓ hygiene (46.1s, 7 tool calls, $0.19)
  ✓ lane:execution-flow (320.7s, 31 tool calls, $1.72)
  ✓ verify (181.1s, 17 tool calls, $1.04)

1 bug(s), 0 question(s), 1 hygiene flag(s). $6.71, 578.6s.
  F1 bug [low] openroad/psm/src/ir_solver.h:49-50: Both dumpMatrix loops still iterate 64-bit matrix.outerSize() with a 32-bit int counter
Draft: ~/.or-review/runs/commit-c227537787bd/c227537787bd-20261119-182249/review.md
```

## How it reviews

The design follows [Sashiko](https://github.com/sashiko-dev/sashiko), the
agentic reviewer behind the Linux kernel's review bot: candidate bugs are found
and verified separately, and every pass must record what it ruled out.

1. **Plan.** A triage agent reads the diff and picks which specialist lanes apply.
2. **Lanes, in parallel.** Three lanes always run: *goal* (does it do what it
   says?), *implementation* (is each line right?) and *execution flow* (does it
   break the program around it?). The OpenROAD profile adds four specialist lanes,
   chosen from 18 months of real bug fixes:
   - *hierarchical vs flat netlist*
   - *lifetime and stale state*
   - *determinism and threads*
   - *memory and numerics*

   Each lane reports **concerns** and the candidates it **dismissed**, both with quoted
   code as proof.
3. **Hygiene, alongside the lanes.** Process checks: tests, Bazel registration, ODB
   schema revision, OpenSTA changes, QoR impact.
4. **Verify.** A lead agent triages every concern and dismissal: proven bugs
   become findings, items disproved by local code are dropped, and everything
   contested goes on to a deep check. That includes dismissals that rest on
   "the callers always…".
5. **Deep checks.** One agent per contested item answers one question. It must
   bring code proof across every call site, for a bug claim and a dismissal alike.

**What agents can do.** Agents read the repository through read-only tools that work
on git objects: `read_file`, `grep`, `find_files`, `list_dir`, `pr_diff`, `git_log`,
`git_show` and `git_blame`. Nothing is checked out, and your working tree is never
touched. There is no shell, no build and no network access.

**Untrusted text.** The PR title and body, and the change's commit messages, are written
by the author, so they are treated as untrusted. Only the goal lane sees them, wrapped as
untrusted data.

## Setup

You need [Bun](https://bun.sh) 1.4+, git, the [GitHub CLI](https://cli.github.com)
signed in (`gh auth login`), a local clone of OpenROAD, and a Gemini API key.

```sh
git clone git@github.com:The-OpenROAD-Project-private/or-review.git
cd or-review
bun install
bun link                     # puts `or-review` on your PATH
```

Create `~/.or-review/config.json`:

```json
{
  "repo_path": "/path/to/your/OpenROAD/clone"
}
```

Then set `GEMINI_API_KEY` in your environment and check the setup:

```sh
or-review doctor
```

The clone can be any OpenROAD clone, including a fork. PR heads are fetched
from the upstream URL in the profile into `refs/or-review/…`, never from `origin`.
Your branches and working tree are left alone. The OpenSTA submodule is read
only if it is checked out in that clone.

### Configuration

`~/.or-review/config.json`, all keys optional except `repo_path`:

```json
{
  "repo_path": "/path/to/OpenROAD",
  "profile": "openroad",
  "concurrency": 4,
  "runs_dir": "/somewhere/else",
  "models": {
    "default": { "model": "google/gemini-4-neon", "thinking": "high" },
    "stages": {
      "lane": { "model": "google/gemini-3.8-flash" },
      "judge": { "model": "google/gemini-3.8-flash", "thinking": "low" }
    }
  }
}
```

- **Stages:** `stages` overrides the model per stage: `plan`, `lane`, `hygiene`,
  `verify`, `deep-check` and `judge`.
- **Overrides:** `--model provider/id` or `OR_REVIEW_MODEL` sets one model for every stage.
  `OR_REVIEW_REPO_PATH` overrides `repo_path`, and `OR_REVIEW_HOME` moves `~/.or-review`.
- **Other providers:** any provider [pi](https://github.com/earendil-works/pi) supports
  works, for example `anthropic/claude-…` with `ANTHROPIC_API_KEY`.

There are no cost limits. Every run reports its tokens and cost per stage.

## Usage

```sh
or-review 12345                                  # a PR, by number or URL
or-review https://github.com/The-OpenROAD-Project/OpenROAD/pull/12345
or-review --commit 4942ac1918                    # one commit
or-review --range origin/master..my-branch       # your branch, before opening a PR
or-review 12345 --json                           # findings.json on stdout
```

Each run writes a directory under `~/.or-review/runs/`:

| File | What |
|---|---|
| `review.md` | The draft, in the order of OpenROAD's review priorities: correctness findings with trigger, consequence, proof and quoted code, then questions for the author, QoR, testing, process, and the candidates ruled out. |
| `findings.json` | The same as data (`RunResult` in `src/core/schema.ts`): every finding with its locations, the lanes that raised it and the dismissals it overruled, plus per-stage usage. |
| `transcripts/` | Every agent's full message log, to see why it concluded what it did. |

[Courtside](https://github.com/The-OpenROAD-Project-private/pr-dashboard)'s PR
pane has an **AI review** button that copies `or-review <number>` for OpenROAD PRs.

## Modes

The stages run on [pi](https://github.com/earendil-works/pi). It was chosen over Google's
Antigravity CLI on a benchmark (see [docs/harness-decision.md](docs/harness-decision.md)).
`--mode solo` runs one reviewer in a single session as a baseline for the pipeline.
`or-review bench-compare` puts benchmark runs side by side: recall, tokens, tool
calls by tool, time and cost. See [docs/modes.md](docs/modes.md).

## Benchmark

`bench/openroad/cases.json` holds real OpenROAD bugs. Each case pairs the commit
that introduced a bug with the commit that later fixed it.

```sh
or-review bench                   # every case
or-review bench --only case-a,case-b
```

`or-review bench` reviews each introducing commit and asks a judge model whether any
finding is the known bug. It writes `summary.md` (recall overall, per lane and per
confidence, and cost), `results.json`, and `labels.csv`, where a person marks each
finding real or not to measure precision. A prompt or profile change is judged by
these numbers, compared at the same model. The profile fingerprint in every report
tells runs apart. See [docs/benchmark-format.md](docs/benchmark-format.md) and
[bench/openroad/README.md](bench/openroad/README.md).

## Layout

| Path | What |
|---|---|
| `src/core/` | The pipeline. `review.ts` is `review(input) → RunResult`, with no terminal or file output, so a future queue worker can call it. `agent.ts` runs one stage as one pi session, `tools.ts` holds the agent tools, `schema.ts` the data contracts, and `prompts/` the engine's universal stage prompts. |
| `src/source/` | git access: target resolution (PR, commit, range) and the read-only `RepoView` over two revisions. |
| `src/cli/` | The `or-review` command, config, the markdown renderer and run output. |
| `src/bench/` | The benchmark runner and judge. |
| `profiles/openroad/` | Everything OpenROAD-specific: core rules, false positives, lanes, hygiene checks and module notes ([format](docs/profile-format.md)). |
| `bench/openroad/` | Benchmark cases and how they were mined. |
| `scripts/mine-bench.ts` | Finds candidate (introducing, fixing) commit pairs in the OpenROAD history. |

## Develop

```sh
bun run check      # typecheck + tests (the pipeline test uses a scripted fake model, no API key)
```

See [AGENTS.md](AGENTS.md) for the rules of the codebase and
[docs/design.md](docs/design.md) for the decisions behind it.
