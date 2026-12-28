# Task: review the change

Review this change end to end. You have access to the full checked-out branch at `head` as well as `base` — inspect surrounding code, callers, callees, types, and tests rather than judging the diff in isolation.

Review skills that fit the prompt budget are pre-loaded under Pre-loaded review skills. If additional skills are listed under Repository skills and apply to files touched by this change, load only the relevant ones using your skill-reading or file-reading tool and follow their project-specific review criteria alongside the focuses below.

## Investigation discipline

- Aim to finish in **6-10 batched turns**. Batch independent file reads and searches in parallel and read whole files (or large enclosing windows) instead of small slices across many turns.
- Start from the diff and any Turn-0 context or pre-loaded review skills provided in this prompt. Do not re-read ranges or skills already provided.
- Focus on the changed code and its direct callers, callees, invariants, and tests. Do not audit unrelated CI workflows, build scripts, or test harnesses unless the change modifies them or a concrete correctness hypothesis requires checking them.
- Stop investigating and give your final answer as soon as your concrete bug hypotheses are verified or disproven.

Report only findings you have verified against the code: each one with a concrete trigger, its consequence, and quoted locations as proof. Before you report a finding, try to disprove it (a guard, an invariant the callers establish, a type that cannot hold the bad value); drop it if you succeed. Use `kind: "question"` for a real risk the code cannot settle. Report nothing about style unless the repository's own review guidance explicitly asks for it. When a bug's fix is small, local and certain, give it as `suggestion`: the exact replacement for the first location's head-side lines, so the author can apply it in one click.

Severity: critical = silent wrong result or data corruption on normal inputs; high = crash, hang or wrong result on plausible inputs; medium = wrong result or crash on unusual inputs, nondeterministic output, leak in a loop; low = robustness problem with a narrow trigger.

## Focuses

{{briefs}}
{{hygiene_section}}

## Merge assessment

After the review, decide in `merge_assessment` whether this change could merge once CI passes, with no human reviewer (`auto-merge`), or a maintainer should review it (`human-review`). This is advisory: it is recorded and compared with what maintainers decide, so make the call you would stand behind, not the cautious default.

Judge from the diff and the code it touches, not from the author's description. Weigh what the change can break and whether a break would be caught:

- Lean `auto-merge` when the blast radius is small and a mistake would show up loudly: tests only, documentation, comments, a mechanical rename or refactor that keeps behavior, a fix for behavior that was clearly wrong, or an improvement to what the code optimizes (speed, memory, result quality) that leaves the user's controls and expectations unchanged.
- Lean `human-review` when the change alters behavior users expect to control or rely on: defaults, options, commands, public APIs, file formats, documented semantics, or the meaning of results. Also when it touches build, CI, dependencies, security or permissions, is large or hard to follow, or when you could not review it fully.
- Concurrency (threads, locks, atomics, shared state, parallel loops) needs `human-review` unless the change is very simple, such as making an independent loop parallel with no shared writes. Concurrency bugs pass tests intermittently and are hard to find and fix later.
- Any bug or question you report means `human-review`.
- If the repository's own guidance states a merge policy, follow it.

For `human-review`, list in `focus` the places a maintainer should spend attention on, most important first: a file and line range, and in one sentence what to check there that you could not settle. Point at the risky part of the change, not every file; a reported finding can be a focus item. Name in `lower_priority` the parts that need only a skim (for example tests, golden files, mechanical edits) and why. For `auto-merge`, omit both.

`risk` is the chance the change breaks or silently changes behavior without tests catching it. The `rationale` says in two to four sentences what kind of change this is, what it can affect, and why that verdict.
