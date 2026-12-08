# Harness decision: pi or agy

These rules decide which agent harness OpenROAD-review runs on. They were written and
committed on 2026-11-19, while the benchmark runs that feed them were still in
progress. At that point a few early per-case outcomes had been seen: 1 agy-pipeline
case, 2 pi-pipeline, 4 agy-solo and 7 pi-solo. No comparison had been computed.

## Evidence

The same 10 benchmark cases, two per lane, run on four setups at the same model
(`gemini-4-neon`, high thinking) and the same Gemini API key (Tier 3). The four
setups are pi pipeline, agy pipeline, pi solo and agy solo. Each setup's
capabilities were matched as closely as agy allowed (the agy engine is preserved at
tag `agy-engine-final`). The judge always runs on pi.

**Primary comparison:** pi pipeline vs agy pipeline, since the pipeline is what
would ship. The solo pair is secondary evidence: it shows whether the harness
difference holds without the pipeline, and whether the pipeline earns its cost.

## Rule

1. **Recall.** A gap of two or more cases out of 10 decides.
2. **Tie (within one case): cost per bug found.** agy wins a tie only if its cost
   per bug found is at most 1.25 times pi's. Cost is list price computed from token
   counts, the same way for both harnesses.
3. **Still tied: speed**, measured as mean wall-clock minutes per case.
4. **Operational vetoes.** The factors below can veto a winner over a concrete
   blocker. They never override a clear recall win (rule 1) except for a security
   blocker.
   - **Control and safety:** how tightly tools can be restricted.
   - **Portability:** runs headless on Linux, in Docker and in CI.
   - **Model flexibility:** which providers and models it can use.
   - **Maintenance:** how debuggable and stable it is, and how open.

## Precision

Precision is reported from a provisional pass. Each finding is checked against the
code and the known fix, and marked real, not real or unsure. The pass is
model-judged and labelled as such. It is reported next to the rule's inputs but is
not one of them. Human labelling is still required for the graduation bar in
`docs/design.md`.

## Outcome

The report states **GO** or **NO-GO** for each harness, quotes the rule step that
decided, and lists the vetoes considered.

## Result (2026-11-20)

**pi: GO. agy: NO-GO.** Decided at rule step 2.

| | pi pipeline | agy pipeline | pi solo | agy solo |
|---|---|---|---|---|
| Recall, as judged | 6/10 | 7/10 | 6/10 | 6/10 |
| Cost per case | $20.49 | $43.20 | $2.88 | $5.82 |
| Cost per hit | $34.14 | $61.71 | $4.80 | $9.70 |
| Minutes per case | 16.6 | 40.2 | 6.5 | 10.1 |
| Precision, provisional | 82% | 69% | 90% | 88% |

1. **Recall:** a gap of 1, inside the tie band.
2. **Cost per bug found:** agy is 1.81× pi, over the 1.25× limit. pi wins.
3. **Speed:** not reached. It would also favor pi.
4. **Vetoes:** none against pi. All four factors favor it:
   - **Control:** agy's web tools can't be denied.
   - **Portability:** agy is a closed binary that needs auth set up.
   - **Model flexibility:** agy offers only Gemini models.
   - **Maintenance:** agy updated itself mid-benchmark and needs several workarounds.

Two benchmark errors came to light, and neither changes the outcome:

- **`rsz-pathgroup-endlist-leak` is not a bug.** Its fix, bbc74b7d17, was reverted as a
  double free in a4f7823a0c. This case was agy's extra hit.
- **The judge missed both pipelines' `pad-gridgraphedge-order` findings.** Each pipeline
  named the known mechanism.

Corrected, recall is 7/9 for each pipeline, and agy's cost per hit is 2.11× pi's.

The agy engine was removed after the decision. The code as benchmarked is at tag
`agy-engine-final`. The engine-neutral parts stayed: per-tool and thinking metrics,
solo mode, `bench-compare` and `--resume`.
