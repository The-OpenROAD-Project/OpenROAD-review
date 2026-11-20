# Modes and benchmark comparison

Every stage runs as a pi SDK session (`src/core/agent.ts`) with the read-only
tools in `src/core/tools.ts`, which read git objects, so nothing is checked
out. Results come back through a `submit` tool validated against the stage's
schema. The `Engine` interface in `agent.ts` keeps the pipeline independent of
the harness. `docs/harness-decision.md` records why the harness is pi.

## Modes

| `--mode` | What runs |
|---|---|
| `pipeline` (default) | plan → lanes ∥ hygiene → verify → deep checks, one session per stage |
| `solo` | one session with every lane's brief (core and profile lanes), the hygiene checks and the author's description, reporting verified findings directly |

Solo is the baseline the pipeline has to beat. It has no separate dismissal
lists, verifier or deep checks. Because it does the goal lane's job, it sees the
author's description, wrapped as untrusted.

## Comparing benchmark runs

```sh
or-review bench --only a,b,c --mode pipeline
or-review bench --only a,b,c --mode solo
or-review bench-compare ~/.or-review/bench/<run1> ~/.or-review/bench/<run2>
```

A run interrupted part-way continues in its own directory with
`or-review bench --resume <run-dir>`. Finished cases are kept, and errored or
missing ones run again. The directory name carries the profile fingerprint and
mode, so a run can't be resumed with different prompts or another mode.

`bench-compare` writes a table to `~/.or-review/bench/compare-<time>.md`. It
covers:

- recall
- findings per case
- cost per case and per hit
- wall time
- input, output, thinking and cache-read tokens
- tool calls in total and by tool
- failed stages
- a per-case breakdown

Cost is the token counts at the model's API list price, computed the same way
for every run. The judge always runs on pi with the judge model.
