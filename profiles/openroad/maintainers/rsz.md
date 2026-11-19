---
title: rsz (Resizer)
paths: ["openroad/rsz/**"]
symbols: ["journalBegin", "journalEnd", "journalRestore"]
---
# rsz: maintainer notes

The Resizer (`include/rsz/Resizer.hh`, `src/Resizer.cc`) does buffering,
gate sizing, VT swaps, cloning, pin swapping, buffer removal and timing
repair (`repair_design`, `repair_timing`, `repair_tie_fanout`, `remove_buffers`,
…). It edits the netlist through ODB and `sta::dbNetwork`, and reads timing
from `sta::dbSta` with parasitics from `est::EstimateParasitics`.

## Edit, then keep timing honest

- Netlist edits must be followed by parasitics invalidation and a timing
  update before slack is read again. Repair loops run inside an
  `est::IncrementalParasiticsGuard`, which registers est's ODB callback so
  edited flat nets are marked invalid; `Resizer::updateParasiticsAndTiming()`
  then runs the incremental update (or a full `estimateParasitics` when
  incremental parasitics are off). `Resizer::invalidateParasitics(net)`
  forwards to `parasiticsInvalid`.
- Edits through `dbITerm::connect(dbModNet*)` or `dbBTerm::connect(dbModNet*)`
  fire no ODB callback; the flat connection change is what invalidates
  parasitics.
- `Resizer::init()` recomputes design area, levelizes STA and clears
  `swappable_cells_cache_`. Code that edits cells or the library view after
  `init()` and relies on those caches must refresh them.

## ECO journal (move undo)

- `Resizer::journalBegin()` opens an ODB ECO (`dbDatabase::beginEco`).
  `journalEnd()` updates incremental timing if the ECO is non-empty and
  commits. `journalRestore()` calls `init()`, `undoEco`, updates timing and
  `invalidateVertexOrdering()`. Each begin needs exactly one end or restore
  on every path.
- Move policies use `MoveCommitter::beginJournal/commitJournal/
  restoreJournal`; the committer keeps one accepted-results level per open
  journal so nested restores roll back the right moves.
- Undo does not replay incremental bookkeeping: area is recounted with
  `recountDesignAreaAfterUndo()`; move counters, `inserted_buffer_set_`,
  `all_inserted_buffer_set_`, `removed_buffer_set_`,
  `resized_multi_output_insts_` and other `sta::InstanceSet`s can hold
  instances the undo destroyed. A change that records state inside a journal
  must say how restore rolls it back.
- `findResizeSlacks` registers rsz's own `OdbCallBack` around its
  `journalRestore()`; that callback only erases `net_slack_map_` entries in
  `inDbNetDestroy`.

## Move framework

- `src/move/*Generator` produces `MoveCandidate`s; `src/policy/*Policy`
  chooses among them; `MoveCommitter::commit` opens a journal, calls
  `apply()` once, then commits or rolls back.
- Contract in `src/move/MoveCandidate.hh`: `estimate()` must not mutate ODB
  or STA, because multi-threaded policies (`*Mt*` generators,
  `SetupParallelEvalPolicy` on `utl::ThreadPool`) call it from worker
  threads with prepared target data. `apply()` runs on the main thread under
  the open journal and is the only place that edits the design.
- Ties in candidate ranking need a deterministic tie-break;
  `resizeWorstSlackNets` breaks slack ties on `dbNet::getId()`.

## Buffer removal and protection

- `canRemoveBuffer` must examine the same flat nets `removeBuffer` merges
  (`bufferRemovalKeepsOutputNet` picks the survivor). It rejects
  dont_touch/fixed instances and nets when `honor_dont_touch_fixed`, SDC-
  constrained pins, nets and instances, and nets that cannot merge
  (`dbNet::canMergeNet`). With `honor_dont_touch_fixed == false`
  (`remove_buffers <insts>`), other dont_touch sinks of the removed net still
  block removal because `mergeNet` would error on them.
- In hierarchical designs the input and output nets of a buffer can be in
  different modules or behind ports; check the mod-net side, top-level
  ports and feedthroughs, not only the flat nets.
- `Resizer::dontTouch(inst|net|pin)` is the rsz-level protection query.

## Units

- STA values are SI (seconds, farads, ohms, meters).
  `Resizer::dbuToMeters`/`metersToDbu` convert; `metersToDbu` errors on
  negative distance and guards against `sta::INF`.

## Review focus

- New edit paths: callback-visible, parasitics invalidated, both netlist
  views updated, journal-safe.
- New state in `Resizer` or a policy: who clears it on `init()`, on journal
  restore, and on net/instance destroy.
- Threaded code: nothing reachable from `estimate()` mutates ODB/STA or a
  shared cache.
- QoR: any change in sizing, buffering or repair decisions needs results on
  several designs; golden `.ok` changes in `test/` often show buffer counts
  and slack.
- Tests: Tcl tests in `test/` (best-practice example
  `test/repair_tie12_hier.tcl`), C++ tests in `test/cpp/`
  (`TestBufferRemoval*.cc`, `TestInsertBuffer.cpp`, `TestResizerMt.cc`).
