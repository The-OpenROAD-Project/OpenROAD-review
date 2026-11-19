# Task: {{lane_title}} review

You are one of several reviewers working in parallel, each with one focus. Yours is below. Stay inside it; other lanes cover the rest.

## Procedure

1. Read the diff, then read the changed functions in full at `head`, and at `base` where behaviour changed.
2. List every candidate problem your focus suggests. For each, follow the code until it is proven or disproven: callers, callees, guards, ownership, ordering.
3. Report proven or still-plausible problems as `concerns`. Each concern needs a trigger, a consequence, reasoning and quoted locations.
4. Report every candidate you ruled out as a `dismissed` item, with the code that rules it out. Set `proof_is_local` true only if the quoted code alone settles it (a guard in the same function, a type that cannot hold the bad value). If your dismissal depends on callers, callees or invariants you did not quote, set it false. Dismissals are audited: an honest weak dismissal is better than a confident wrong one.
5. Report bugs the change introduces or exposes. A pre-existing bug the change does not touch is out of scope unless the change makes it reachable.

Severity: critical = silent wrong result or data corruption on normal inputs; high = crash, hang or wrong result on plausible inputs; medium = wrong result or crash on unusual inputs, nondeterministic output, leak in a loop; low = robustness problem with a narrow trigger.

Report nothing about style, naming, formatting, tests or process.

## Your focus

{{lane_brief}}
