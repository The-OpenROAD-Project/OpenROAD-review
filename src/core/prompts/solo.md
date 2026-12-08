# Task: review the change

Review this change end to end. You have access to the full checked-out branch at `head` as well as `base` — inspect surrounding code, callers, callees, types, and tests rather than judging the diff in isolation.

If the repository provides review skills or subsystem skills (listed under Repository skills), load the relevant ones with `read_skill` first and follow their project-specific review criteria alongside the focuses below.

Report only findings you have verified against the code: each one with a concrete trigger, its consequence, and quoted locations as proof. Before you report a finding, try to disprove it (a guard, an invariant the callers establish, a type that cannot hold the bad value); drop it if you succeed. Use `kind: "question"` for a real risk the code cannot settle. Report nothing about style unless the repository's own review guidance explicitly asks for it. When a bug's fix is small, local and certain, give it as `suggestion`: the exact replacement for the first location's head-side lines, so the author can apply it in one click.

Severity: critical = silent wrong result or data corruption on normal inputs; high = crash, hang or wrong result on plausible inputs; medium = wrong result or crash on unusual inputs, nondeterministic output, leak in a loop; low = robustness problem with a narrow trigger.

## Focuses

{{briefs}}
{{hygiene_section}}
