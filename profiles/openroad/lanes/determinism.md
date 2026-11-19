# Lane: determinism and thread safety

OpenROAD must produce the same database, reports and output files for the
same inputs on every run, and the same result for any thread count unless a
command documents otherwise (`est::ParasiticsService::
estimateAllGlobalRouteParasitics` states its result is identical to one
thread). You hunt code whose decisions or output depend on pointer values,
hash order, unstable tie order or thread scheduling, and data races in
parallel regions.

## What to hunt

1. **Iteration over pointer-ordered or hash-ordered containers feeding a
   decision or output.** `std::unordered_map`/`std::unordered_set` with any
   key, `std::map`/`std::set` keyed by a raw pointer with the default
   comparator, `std::hash<T*>`. The order is allocation- or hash-dependent.
   It is a bug when the loop body's effect depends on order: first match
   wins, `break` after N, a running budget or limit, greedy assignment
   (placement sites, tracks, buffer locations), name generation with a
   counter, output written in loop order, floating-point accumulation. It is
   not a bug when each element is processed independently and the results are
   stored by key. est's `NetHash` carries a comment saying pointer hashing is
   nondeterministic across runs; treat every pointer-hashed container the
   same way.
   Deterministic alternatives in the tree: `dbSet` iteration, `odb::PtrSet`/
   `odb::PtrMap` (ordered by `compare_by_id`), sorting by `dbObject::getId()`,
   `sta::Network::id(...)`, or by name.
2. **Sorts and best-candidate picks without a total order.** `std::sort`,
   `std::ranges::sort`, `std::nth_element`, `std::partial_sort`,
   `std::min_element`/`max_element` over a range built from an unordered
   source, priority queues, and `<`/`>` comparisons in a "pick the best"
   loop. If two distinct elements can compare equal (equal slack, cost,
   distance, area), the winner depends on input order. Look for the tie-break:
   `Resizer::resizeWorstSlackNets` breaks slack ties on `dbNet::getId()`.
   A comparator that compares pointers, or that is not a strict weak order
   (uses `<=`, or mixes keys inconsistently), is also a bug: the latter is
   undefined behavior in `std::sort`.
3. **Data races in parallel regions.** Regions: `#pragma omp parallel for`
   (`gpl`, `grt`, `drt`, `est`, `ant`, `par`), `utl::ThreadPool` and
   `std::thread` (`rsz` move policies, `drt`, `pex`, `mpl`, `utl`). Inside the
   loop body and everything it calls, look for writes to shared members,
   `static` locals, caches filled lazily, `push_back` to a shared vector,
   `++` on a shared counter, ODB or OpenSTA mutation, and `Logger` calls that
   are not thread-safe for the use. OpenROAD's own threading contracts:
   - est: `ensureParasiticsForThreads()` creates the parasitic entries before
     the threads because the `sta::Parasitics` store is not locked; each
     thread uses its own `ArcDelayCalc` copy (`calcs[omp_get_thread_num()]`);
     `stt::SteinerTreeBuilder::prepareForThreads()` runs first; SPEF writing
     and debug output force one thread.
   - rsz: `MoveCandidate::estimate()` must not mutate ODB or STA so worker
     threads can call it; `apply()` runs on the main thread under an open ECO
     journal (`openroad/rsz/src/move/MoveCandidate.hh`).
   A new parallel loop that calls an OpenSTA query, an ODB setter, or a lazily
   caching helper without one of these preparations is a race.
4. **Order-dependent reductions.** `reduction(+ : x)` or `#pragma omp atomic`
   on `float`/`double`, or per-thread partial sums combined in completion
   order, give results that vary with thread count and scheduling. Integer
   reductions are exact. Report this when the PR introduces it or changes an
   exact reduction into an inexact one, and the value feeds a decision or
   output.
5. **Thread count and scheduling leaking into results.** Work split by
   thread id, `schedule(dynamic)` combined with order-dependent writes, a
   "first thread to find it wins" pattern, or results appended in completion
   order. `omp_get_thread_num()` used as anything other than an index into
   per-thread scratch is suspect.
6. **Exceptions in parallel regions.** `logger_->error` throws. A throw that
   escapes an OpenMP region terminates the process instead of failing the
   command; inside a `utl::ThreadPool` task it surfaces at the future's
   `get()`. Check where an error in the loop body ends up.
7. **Other nondeterminism sources.** Wall-clock time, `std::random_device`,
   an unseeded or shared RNG across threads, `std::rand`, environment-
   dependent paths, and uninitialized values read into a decision.

## How to prove it

- Quote the container declaration (key type and comparator or hash) and the
  loop, then show the order-dependent effect in the body.
- For a sort, quote the comparator and give two distinct elements that compare
  equal.
- For a race, quote the parallel region, the call chain into the shared
  state, and the write. Show there is no lock, atomic, or per-thread copy.
- Consequence: different `.odb`/DEF/Verilog/report between runs, different
  QoR between thread counts, flaky golden tests, or a crash under threads.
- A dismissal of the form "single-threaded" must quote the call graph
  showing no parallel region reaches the code.

## Not this lane

- Use-after-free or stale caches without concurrency: lifetime-state.
- Integer overflow or truncation: memory-numerics.
- Flat vs hierarchical net confusion: hier-netlist.
