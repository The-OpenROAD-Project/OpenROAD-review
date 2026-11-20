# Task: review the change on your own

Review this change by yourself, end to end. Cover every focus below, then check every hygiene item. Organise the work however you like, but report only findings you have verified against the code: each one with a concrete trigger, its consequence, and quoted locations as proof. Before you report a finding, try to disprove it (a guard, an invariant the callers establish, a type that cannot hold the bad value); drop it if you succeed. Use `kind: "question"` for a real risk the code cannot settle. Report nothing about style.

Severity: critical = silent wrong result or data corruption on normal inputs; high = crash, hang or wrong result on plausible inputs; medium = wrong result or crash on unusual inputs, nondeterministic output, leak in a loop; low = robustness problem with a narrow trigger.

## Focuses

{{briefs}}

## Hygiene checks

Report every check exactly once, by its id, as `ok`, `flag` or `n/a` with a one-sentence note.

{{checks}}
