# Engines and benchmark comparison

`openroad-review` runs solo reviewer sessions behind the `Engine`
interface in `src/core/agent.ts` (`pi` runs parallel reviewers across
`models.reviews` by default; `agy` runs one single reviewer):

| `--engine` | Harness | Notes |
|---|---|---|
| `pi` (default) | pi SDK (`src/core/agent.ts`) | Runs three parallel solo sessions (`gemini-4-neon`, `gemini-helium`, `gemini-4-hydrogen`) by default, or one model via `--model`. Supports Gemini, Claude, OpenAI/Codex via API keys and `--allow-exec` locally (with isolated temporary worktrees per reviewer). |
| `agy` | Antigravity CLI (`src/core/agy.ts`) | Kept for single-reviewer benchmarking (`--engine agy`). Ignores `models.reviews` in `config.json` and rejects comma-separated `--model` lists. Read-only git allow-list (`agy-git.ts`), Gemini API key only. Runs in its own head worktree with agent instruction files (`AGENTS.md`, `GEMINI.md`, `CLAUDE.md`, `.agents/`, `.gemini/`, `.claude/`) left out, since agy would load them from a PR. Refuses `--deadline`. |

## Comparing benchmark runs

```sh
openroad-review bench --only a,b,c --engine pi
openroad-review bench --only a,b,c --engine agy
openroad-review bench-compare ~/.openroad-review/bench/<run1> ~/.openroad-review/bench/<run2>
```

A run interrupted part-way continues in its own directory with
`openroad-review bench --resume <run-dir>`. Finished cases are kept, and errored or
missing ones run again. The directory name carries the profile fingerprint,
engine, and effective review/judge model configuration tag, so a run cannot be
resumed with different prompts, models, or another engine.

`bench-compare` writes a table to `~/.openroad-review/bench/compare-<time>.md`
covering recall, findings per case, cost per case and per hit, wall time,
token breakdowns, tool calls by tool, failed stages, and a per-case table.
Cost is computed at list price from token counts the same way for every run.
The judge always runs on `pi`.
