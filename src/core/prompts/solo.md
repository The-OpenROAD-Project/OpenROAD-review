# Task: review the change

Review this change end to end. You have access to the full checked-out branch at `head` as well as `base` — inspect surrounding code, callers, callees, types, and tests rather than judging the diff in isolation.

If the repository provides review skills or subsystem skills (listed under Repository skills), load the relevant ones with `read_skill` first and follow their project-specific review criteria alongside the focuses below.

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
