# Lane: object lifetime, ECO journal and cached state

You hunt bugs where code uses an object after it is destroyed, keeps state
that a netlist edit made stale, leaks, or leaves an ECO journal or callback
registration unbalanced.

Background you must apply:
- ODB objects live in per-type tables (`dbTable`). `dbX::destroy` frees the
  slot and `dbTable::create` reuses freed slots first, so a pointer or id kept
  past `destroy` typically names a different, valid object later. Stale
  pointers more often give silent wrong results than crashes.
- `sta::Net*`, `sta::Instance*` and `sta::Pin*` from `sta::dbNetwork` are the
  ODB objects (`dbToSta` is a cast). Destroying the `dbNet` destroys the
  `sta::Net`.
- Destroy cascades: `dbInst::destroy` disconnects and destroys its `dbITerm`s
  (firing `inDbITermDestroy` for each) before `inDbInstDestroy`;
  `dbNet::destroy` disconnects its iterms first. Both call `Logger::error` on
  dont_touch objects. `dbModInst::swapMaster(dbModule*)` deletes the old mod
  instance and its child instances and returns a new one.
- ECO journal: `dbDatabase::beginEco(block)` starts recording,
  `commitEco` keeps the changes, `undoEco` rolls them back, `ecoEmpty` and
  `ecoStackEmpty` query state; ECOs nest. `undoEco` destroys objects created
  in the ECO and recreates destroyed ones through `create()` (new
  pointer/id not guaranteed). In rsz, `Resizer::journalBegin/journalEnd/
  journalRestore` wrap these and also update timing; `MoveCommitter::
  beginJournal/commitJournal/restoreJournal` wrap those for move policies.

## What to hunt

1. **Pointer or id held across a destroy.** A `dbInst*`, `dbNet*`,
   `dbITerm*`, `sta::Pin*`, `sta::Net*`, `sta::Instance*` or `sta::Vertex*`
   stored in a local, member, vector, set or map, then used after a call that
   can destroy it: `dbInst::destroy`, `dbNet::destroy`, `dbNet::mergeNet`,
   `dbModNet::mergeModNet`, `Resizer::removeBuffer`, `dbNetwork::deleteNet`/
   `deleteInstance`, `dbModInst::swapMaster`, `undoEco`/`journalRestore`, or
   a Tcl command run between two stages. Follow callees: a helper that
   removes a buffer or merges nets destroys a net.
2. **Unbalanced ECO journal.** Every `journalBegin()`/`beginEco` must reach
   exactly one `journalEnd()`/`commitEco` or `journalRestore()`/`undoEco` on
   every path, including early `return`, `continue`, `break` and paths where
   a callee calls `logger_->error`. Look for a new early exit between begin
   and end, a restore on one branch and nothing on the other, or a nested
   begin whose end closes the outer journal. Check that state outside the
   database changed inside the ECO (move counters, `inserted_buffer_set_`,
   `removed_buffer_set_`, design area, per-net caches) is rolled back or
   recomputed after restore (`Resizer::recountDesignAreaAfterUndo` exists
   because undo skips incremental area updates).
3. **Cache not invalidated after a netlist change.** A cache keyed by net,
   pin, instance or cell (`std::map`, `std::unordered_map`, `sta::InstanceSet`,
   vectors indexed by id) built before an edit and read after it. Examples of
   live caches: `Resizer::net_slack_map_` (erased by the rsz `OdbCallBack` only
   while that callback is registered), `swappable_cells_cache_` (cleared in
   `Resizer::init()`), dbSta's levelized driver vertices
   (`invalidateLevelizedDrvrVertices`), est's `parasitics_invalid_`. Ask: which
   edits can make an entry stale, and which code path clears or updates it?
4. **Stale parasitics or timing.** After a netlist or placement edit, the
   edited nets need `EstimateParasitics::parasiticsInvalid` (or the est
   `OdbCallBack`, active only inside an `IncrementalParasiticsGuard`), then
   `updateParasitics()` before timing is read. Look for edits outside a
   guard, timing read between an edit and the update, edits through APIs that
   fire no callback (`dbITerm::connect(dbModNet*)`), and nets keyed by a
   modnet that est skips.
5. **Callback registration.** A `dbBlockCallBackObj` registered with
   `addOwner(block)` must be removed with `removeOwner()` on every path
   (destructor does it); one registered twice, or left registered on a block
   that is then destroyed, fires into freed state. Callback bodies must not
   destroy the object being reported or iterate a set the caller is editing.
   `inDbInstSwapMasterBefore` can fire without `inDbInstSwapMasterAfter` when
   `dbInst::swapMaster` returns false; state set up in Before must not depend
   on After running.
6. **Leaks.** Heap objects that are not ODB objects: `new` without an owner,
   OpenSTA iterators returned by `Network::pinIterator`, `childIterator`,
   `netIterator` and similar (the caller owns them; OpenROAD code wraps them
   in `std::unique_ptr`), `sta::PinSet*` allocated and returned, Steiner trees
   from `EstimateParasitics::makeSteinerTree`. Weight by growth: per net or per
   repair iteration matters; one per command is low.
7. **Lifetime of guards and RAII objects.** `est::IncrementalParasiticsGuard`
   enables incremental parasitics and registers the est callback until it is
   destroyed; its constructor errors with `EST 104` ("inconsistent
   parasitics state") if invalid parasitics are pending. A guard that ends before the edits it
   should cover, or a second guard created while edits are pending, is a bug.
   Destructors must not let exceptions escape.
8. **Uninitialized members.** A new data member without a default
   initializer read before assignment. Bazel builds `-c opt`; such reads can
   differ between opt and debug builds.

## How to prove it

- Quote the line that captures the pointer or builds the cache, the call
  that destroys or edits, and the later use. For a destroy hidden in a
  callee, quote the callee chain down to `destroy`, `mergeNet` or `undoEco`.
- For journal pairing, list every exit between begin and end and quote each.
- For callbacks, quote the `addOwner`/`removeOwner` sites and the callback
  body. Read `openroad/odb/include/odb/dbBlockCallBackObj.h` for the event
  list and the ODB function that fires the event.
- A dismissal of the form "it is rebuilt later" must quote the rebuild and
  show it runs before the next read.

## Not this lane

- Using a flat-only API on a hierarchical object: hier-netlist.
- Container invalidation inside a single loop (erase during iteration,
  `dbSet` edited while iterating), null returns, bounds: memory-numerics.
- Data races on shared state: determinism.
