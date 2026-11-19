---
title: est (parasitics estimation)
paths: ["openroad/est/**"]
symbols: ["IncrementalParasiticsGuard", "estimateParasitics", "EstimateParasitics", "ParasiticsSrc"]
---
# est: maintainer notes

`est::EstimateParasitics` (`include/est/EstimateParasitics.h`,
`src/EstimateParasitics.cpp`, `src/MakeWireParasitics.cpp`) estimates wire
parasitics for STA from placement (Steiner trees) or from global routes, and
keeps them up to date during incremental optimization. `set_wire_rc`,
`set_layer_rc` and `estimate_parasitics` are its Tcl commands.
`est::ParasiticsService` is the interface other tools look up.

## Sources and state

- `ParasiticsSrc`: `kNone`, `kPlacement`, `kGlobalRouting`,
  `kDetailedRouting`. `estimateParasitics(src)` rebuilds all of them;
  `designParasiticsSrc()` picks global routes when present, else placement,
  and `kNone` after `read_spef` (`spefRead()`).
- `setParasiticsSrc` errors while incremental parasitics are enabled.
- Wire RC is per technology and per scene (`WireRC`, `wire_rc_` keyed by
  `dbTech*`; the `nullptr` entry holds defaults).

## Incremental updates

- `IncrementalParasiticsGuard` (RAII): on construction, if incremental mode
  is off, it errors (`EST 104`) when invalid nets are already pending,
  enables incremental mode and registers est's `OdbCallBack` on the block.
  On destruction it unregisters the callback, finishes incremental routes,
  calls `updateParasitics()` (catching and warning on exceptions) and
  disables incremental mode. Guards are reentrant: an inner guard does
  nothing.
- The callback (`src/OdbCallBack.cpp`) marks nets invalid on net create,
  iterm connect/disconnect and instance swap-master, and erases parasitics on
  net destroy. It is active only while a guard is alive: edits outside a
  guard are not tracked.
- `parasiticsInvalid(const sta::Net*)` resolves the net with
  `findFlatDbNet` and ignores supply nets and the case where no estimate
  exists yet. The invalid set (`parasitics_invalid_`) holds flat nets only;
  `updateParasitics()` skips non-flat nets.
- `updateParasitics()` errors (`EST 109`) when incremental mode is off. It
  clears the network's cached net-driver map before re-estimating.
- `eraseParasitics` deletes the parasitic network of a destroyed net, not just
  its invalid marker, because the `sta::Net*` is the `dbNet*` and the slot is
  reused by the next `dbNet::create`.

## Threads

- `estimateRoutesInParallel` and the placement estimation loop run
  `#pragma omp parallel for` over nets. Preconditions: `ensureParasiticsForThreads()`
  first (the `sta::Parasitics` store is not locked, so entries are created
  before the threads), one `ArcDelayCalc` copy per thread indexed by
  `omp_get_thread_num()`, and `stt::SteinerTreeBuilder::prepareForThreads()`.
  SPEF writing and est debug output force one thread.
- Results must not depend on thread count: each net is estimated and stored
  by net and driver pin (`ParasiticsService::estimateAllGlobalRouteParasitics`
  documents this).
- `parasitics_invalid_` and `observer_estimated_nets_` are
  `std::unordered_set` with a pointer hash (`NetHash`); iterating them is
  hash-ordered. That is safe only while each net's estimate is independent
  of the others.

## Ownership

- `makeSteinerTree(...)` returns a heap `SteinerTree*` owned by the caller
  (rsz deletes it), or `nullptr` for nets with fewer than two pins or
  unplaced pins.
- `est` holds raw `dbNet*`/`sta::Net*` in its sets; any new container keyed
  by nets must be cleaned on `inDbNetDestroy` (see `eraseParasitics`).

## Units

- Wire RC is ohms/meter and farads/meter; lengths go through
  `dbuToMeters(int)`. Mixing microns, DBU and meters in a new formula is the
  most common numeric mistake here.

## Review focus

- New netlist-editing code in other modules (rsz, cts, grt incremental): is
  it inside a guard, or does it invalidate nets explicitly?
- Any new per-net cache: invalidated on net destroy and on connectivity
  change; keyed by flat nets.
- Parallel changes: preconditions above, no shared mutable state.
- QoR: estimate changes shift every timing-driven stage; ask for results
  across designs.
- Tests: `test/` (`make_parasitics*.tcl`, `.spefok` goldens), C++ tests in
  `test/cpp/`.
