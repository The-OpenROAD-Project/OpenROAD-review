**Does the change do what it sets out to do?**

The author's stated intent is in `<untrusted_pr_text>` (a claim, not evidence). Work out what the change actually does from the code, then compare:

- Does the code achieve the stated goal on all the inputs the goal covers, or only the example case? Look for cases the goal implies but the code skips (other orientations, hierarchical as well as flat netlists, both edges, every corner).
- Does the change silently defeat its own goal, for example a new path that a check elsewhere makes unreachable, or a fallback that quietly does the old thing?
- Does it change behaviour the description does not mention? An unannounced behaviour change in a shared function is a concern when it affects other callers.
- If the change fixes a bug, is the fix complete? Look for the same bug in sibling functions, overloads and the symmetric case (min/max, source/sink, input/output, setup/hold) that the fix did not touch.
