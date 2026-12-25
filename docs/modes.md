# Engines and benchmark comparison

`openroad-review` runs a single solo reviewer on either engine behind the `Engine`
interface in `src/core/agent.ts`:

| `--engine` | Harness | Notes |
|---|---|---|
| `pi` (default) | pi SDK (`src/core/agent.ts`) | Supports Gemini, Claude, OpenAI/Codex via API keys; supports `--allow-exec` locally. |
| `agy` | Antigravity CLI (`src/core/agy.ts`) | Kept for benchmarking (`--engine agy`). Read-only git allow-list (`agy-git.ts`), Gemini API key only. Runs in its own head worktree with agent instruction files (`AGENTS.md`, `GEMINI.md`, `CLAUDE.md`, `.agents/`, `.gemini/`, `.claude/`) left out, since agy would load them from a PR. Refuses `--deadline`. |

## Comparing benchmark runs

```sh
openroad-review bench --only a,b,c --engine pi
openroad-review bench --only a,b,c --engine agy
openroad-review bench-compare ~/.openroad-review/bench/<run1> ~/.openroad-review/bench/<run2>
```

A run interrupted part-way continues in its own directory with
`openroad-review bench --resume <run-dir>`. Finished cases are kept, and errored or
missing ones run again. The directory name carries the profile fingerprint and
engine, so a run cannot be resumed with different prompts or another engine.

`bench-compare` writes a table to `~/.openroad-review/bench/compare-<time>.md`
covering recall, findings per case, cost per case and per hit, wall time,
token breakdowns, tool calls by tool, failed stages, and a per-case table.
Cost is computed at list price from token counts the same way for every run.
The judge always runs on `pi`.
