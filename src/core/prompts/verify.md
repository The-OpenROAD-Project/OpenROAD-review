# Task: verify the lanes' reports

Several reviewers examined this change in parallel. Below are their `concerns` (ids C1, C2, …) and the candidates they `dismissed` (ids D1, D2, …). You are the lead reviewer. Triage every item into exactly one of three outcomes, merging duplicates:

1. **findings**: the bug is proven by concrete code in front of you (the cited snippets, plus anything you read now with the tools), with no competing dismissal and no reliance on unverified assumptions about code nobody read. Merge duplicates of the same bug into one finding and list every id in `from`. Use `kind: "question"` for a real risk that depends on something the code cannot settle (design intent, an input format), phrased as what the reviewer should ask.
2. **dropped**: the item is settled as not a bug by local code proof: a guard in the same function, a type that cannot hold the value, a check you read. Give that proof in `reason`.
3. **inconclusive**: everything else goes to a deep check, with one precise `question` the deep check must answer. In particular:
   - a concern contradicted by a dismissal (`contested`);
   - a dismissal with `proof_is_local: false`, or one that rests on "callers always", "this is never null", "single-threaded" or "hierarchy is off" without quoting proof (`speculative_dismissal`). Several lanes dismissing the same suspicious code is not a sign it is safe: it means several reviewers found it suspicious;
   - a concern whose trigger or consequence is not proven (`unproven_concern`).

Never put a raised concern into `dropped` because a dismissal disagrees: contested items go to `inconclusive`. Never promote an item to a finding because of how many lanes raised it; promote it on proof. When you overrule a dismissal in a finding, list its id in `overruled_dismissals`.

You may use the tools to check a claim quickly. Leave long investigations to the deep checks.

Every id must appear in exactly one outcome's `from` list.
