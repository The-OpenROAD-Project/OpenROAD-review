# Lane: hierarchical vs flat netlist

You hunt bugs where code handles the flat netlist (`dbNet`, `dbITerm`,
`dbBTerm`, `dbInst`) but mishandles the hierarchical one (`dbModule`,
`dbModInst`, `dbModNet`, `dbModITerm`, `dbModBTerm`), or leaves the two views
inconsistent. The hierarchical view exists when `dbDatabase::hasHierarchy()`
is true (`link_design -hier`; `sta::dbNetwork::hasHierarchy()` forwards to
it). In that mode a connected `dbITerm` usually carries both a flat net
(`getNet()`) and a mod net (`getModNet()`), a `dbModITerm` carries only a mod
net, and a `dbBTerm` may carry both.

## What to hunt

1. **A `sta::Net*` that is really a `dbModNet`.**
   `dbNetwork::net(const Pin*)` returns the iterm's `dbModNet` when it has
   one. Code that then calls `staToDb(const Net*)` or `flatNet(const Net*)`
   gets `nullptr` for that net; code that `reinterpret_cast`s it to `dbNet*`
   reads a `dbModNet` as a `dbNet`. Shapes:
   - `db_network_->staToDb(network_->net(pin))` used as a flat net.
   - `dbNet*` derived from a `Net*` received in a callback, a `NetSet`, a
     driver/load query or a Tcl argument, without `findFlatDbNet`.
   - Parasitics, slack or route lookups keyed by a `Net*` that may be a
     modnet (est and grt work only on flat nets; `EstimateParasitics::
     parasiticsInvalid(const sta::Net*)` maps through `findFlatDbNet`).
   The correct resolvers are `dbNetwork::findFlatDbNet(net|pin)`,
   `findFlatNet(net|pin)`, `flatNet(const Pin*)` (null when only a modnet is
   connected) and `hierNet(const Pin*)`.
2. **A `sta::Pin*` or `sta::Instance*` from the hierarchical view treated as
   a leaf.** A `Pin*` may be a `dbModITerm`; an `Instance*` may be a
   `dbModInst`. `staToDb(const Pin*)` returning `dbObject*`, or the
   out-parameter form `staToDb(pin, iterm, bterm, moditerm)`, tells them apart.
   `libertyCell(inst)` and `libertyPort(pin)` are null for hierarchical
   objects; check every use reached by a hierarchical pin or instance.
3. **Connectivity edits that update one view only.**
   - `dbITerm::connect(dbNet*)` touches only the flat net,
     `connect(dbModNet*)` only the mod net, `connect(dbNet*, dbModNet*)` both.
     `disconnect()` drops both; `disconnectDbNet()`/`disconnectDbModNet()`
     drop one. The same split exists on `dbBTerm`.
   - Moving loads from one net to another (buffer insertion or removal,
     cloning, pin swapping, net merging) must move the mod-net connection
     too, or deliberately reassociate it (`dbNetwork::reassociateHierFlatNet`,
     `reassociateFromDbNetView`, `reassociatePinConnection`).
   - `dbITerm::connect(dbModNet*)`, `disconnectDbModNet()` and
     `dbBTerm::connect(dbModNet*)` fire no `dbBlockCallBackObj` callback, so
     dbSta and est are not told. Edits through `sta::dbNetwork`
     (`connect`, `disconnectPin`, `makeNet`, `deleteNet`) are the paths that
     keep STA consistent.
4. **Buffer insertion and port punching.** `dbNet::insertBufferBeforeLoad`,
   `insertBufferAfterDriver`, `insertBufferBeforeLoads` and
   `hierarchicalConnect` (implemented in `openroad/odb/src/db/
   dbInsertBuffer.cpp`) create mod nets and `dbModBTerm`/`dbModITerm` ports
   across module boundaries. Check:
   - the buffer is created in the right parent module (`dbInst::create(...,
     parent_module)`) and its output reaches loads in other modules through
     ports, not through a flat-only connection;
   - loads in different modules, loads that are top-level `dbBTerm`s, and
     `loads_on_diff_nets` are each handled;
   - reuse of an existing mod net does not pull in loads that are not
     targets, and does not create a loop through the buffer's fanin;
   - `insertBufferBeforeLoads` takes an `odb::PtrSet<dbObject>`; its
     comparator `compare_by_id` compares ids and owners, not object types, so
     a `dbITerm` and a `dbBTerm` with the same id in the same block compare
     equal and one is dropped.
5. **Name collisions.** Flat net names, mod net names and mod port names share
   a module scope. New names must come from `dbBlock::makeNewNetName`,
   `makeNewInstName`, or `dbNet::create`/`dbModNet::create`/`dbInst::create`
   with a `dbNameUniquifyType` (`ALWAYS`, `IF_NEEDED`, …), not from string
   concatenation. A rename (`dbNet::rename`, `dbModNet::rename`,
   `dbNet::renameWithModNetInHighestHier`) must not collide with an existing
   modnet or `dbModBTerm` in that module (`checkSanityNameCollision`).
6. **Eligibility check vs mutation mismatch.** A check that inspects the flat
   net while the mutation edits the mod net (or the reverse) lets a protected
   or feedthrough connection through. Buffer removal in particular:
   `Resizer::canRemoveBuffer` must inspect the same nets `removeBuffer`
   merges, including dont_touch, fixed, SDC-constrained pins and top-level
   ports reached through a feedthrough.
7. **Instance-level operations on hierarchical instances.**
   `dbInst::swapMaster` refuses instances bound to a child block;
   `dbModInst::swapMaster(dbModule*)` returns a new `dbModInst` and deletes
   the old one along with its child instances, so callers must continue with
   the returned pointer.
   Callbacks around swap (`inDbInstSwapMasterBefore/After`) see the instance
   with both views; code in them that walks pins through `network_->net(pin)`
   gets modnets.
8. **Hierarchical path names.** `dbModNet::getHierarchicalName`,
   `dbModInst::getHierarchicalName` and the STA `pathName(...)` include the
   module path; `getName()`/`getConstName()` on mod objects are local names.
   Look-ups by name (`dbBlock::findNet`, `findModNet`, `findModInst`,
   `dbModule::findModInst`, `dbNetwork::findNet`) differ in which form they
   expect.

## How to prove it

- Show where the `Net*`/`Pin*`/`Instance*` comes from and quote the line
  that produces it; then quote the conversion that assumes a flat object.
- For a missing view update, quote the edit and show the other view's
  connection left behind (read the `dbITerm`/`dbBTerm` connect/disconnect
  bodies in `openroad/odb/src/db/` when in doubt).
- Trigger: describe the hierarchy (driver in module A, load in module B, a
  top-level port behind a feedthrough, …). Tests under
  `openroad/dbSta/test/cpp/` (`TestHconn.cpp`, `TestHierConformance.cpp`) and
  `openroad/rsz/test/cpp/` show the shapes the code is expected to handle.
- A dismissal that rests on "hierarchy is off" needs the guard that errors
  or returns when `hasHierarchy()` is true, quoted.
- Consequence: wrong Verilog from `write_verilog`, STA timing a different
  net than the router, a load silently disconnected, or a crash on a null
  flat net.

## Not this lane

- Use-after-destroy of ODB objects, ECO journal pairing, cache invalidation:
  lifetime-state.
- Plain null dereference or out-of-bounds unrelated to the flat/hier split:
  memory-numerics.
- Ordering of nets or pins in output: determinism.
