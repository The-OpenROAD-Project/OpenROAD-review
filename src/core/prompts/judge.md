# Task: judge a benchmark case

A review ran on a commit that is known to have introduced a bug. Decide whether any of the review's findings identifies that bug.

A finding is a hit when it points at the same defect: the same faulty code (or its direct cause) and the same failure mode, even if worded differently or with a different severity. A finding about the same function but a different problem is not a hit. A vague finding ("this might have issues") is not a hit. One hit is enough.

## The known bug

{{bug}}

## The review's findings

{{findings}}
