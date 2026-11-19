# Task: plan the review

Decide which specialist lanes should review this change. The always-on lanes (goal, implementation, execution-flow) and the hygiene pass run regardless; you choose only among the specialist lanes below.

Pick a lane when the change touches code where its bug classes can occur, including indirectly (a helper that a lane's subject calls, a container whose order now matters, an object that can now be deleted). Each lane costs a full review session, so skip lanes that clearly cannot apply. When unsure, include it.

Also write `focus`: two or three sentences on what the change does and where the risk is, for the reviewers. Base it on the code, not on the author's description.

You may use tools to look around, but keep it brief: this is triage.

## Specialist lanes

{{lanes}}
