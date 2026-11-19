---
title: dbSta (OpenSTA on OpenDB)
paths: ["openroad/dbSta/**"]
symbols: ["staToDb", "dbToSta", "dbNetwork"]
---
# dbSta: maintainer notes

dbSta connects OpenSTA (submodule `openroad/sta`) to OpenDB. `sta::dbSta`
(`include/db_sta/dbSta.hh`) is the `sta::Sta` used by every tool;
`sta::dbNetwork` (`include/db_sta/dbNetwork.hh`, `src/dbNetwork.cc`) implements
OpenSTA's `Network` API over ODB; `dbStaCbk` (in `src/dbSta.cc`) keeps STA in
step with ODB edits. `dbEditHierarchy` and `dbSdcNetwork` support
hierarchical edits and SDC name lookup.

## Object mapping

- STA objects are ODB objects. `dbToSta(dbInst*)`, `dbToSta(dbNet*)` are
  `reinterpret_cast`s; `dbToSta(dbITerm*)` returns the iterm pointer plus a
  tag (`PinPointerTags`), so a `Pin*` is never a raw `dbITerm*`. Convert only
  through `staToDb`/`dbToSta`/`flatPin`/`hierPin`.
- A `Net*` is a `dbNet*` or a `dbModNet*`; an `Instance*` is a `dbInst*` or
  `dbModInst*`; a `Pin*` is a `dbITerm`, `dbBTerm` or `dbModITerm`.
- `net(const Pin*)` returns the iterm's `dbModNet` when it has one, else its
  `dbNet` (bterms on a chiplet boundary return the chip net).
- `staToDb(const Net*)` and `flatNet(const Net*)` return `nullptr` for
  anything that is not a `dbNet`. `flatNet(const Pin*)` returns `nullptr` when
  only a modnet is connected; `hierNet(const Pin*)` returns the modnet or
  `nullptr`. `findFlatDbNet`/`findFlatNet` resolve a modnet to its flat net.
- `libertyPort(const Pin*)` is non-null only for leaf iterms; bterm and
  moditerm pins return `nullptr`.
- `id(const Net*)`: in hierarchical or 3DIC mode the id is a tagged ODB id
  (`getDbNwkObjectId`, which errors if the ODB id exceeds the tag capacity);
  in flat mode it is the `dbNet` id and asserts the net is flat. Ids are
  deterministic; prefer them over pointer order for sorting and hashing.

## Hierarchy

- `dbNetwork::hasHierarchy()` forwards to `dbDatabase::hasHierarchy()`, set
  by `link_design -hier` (`src/dbReadVerilog.tcl`, `OpenRoad.cc`).
- Edits that must keep both netlist views consistent go through
  `dbNetwork::connect`, `disconnectPin`, `makeNet`, `deleteNet`, and the
  reassociation helpers `reassociateHierFlatNet`, `reassociateFromDbNetView`,
  `reassociatePinConnection`. Direct ODB edits that touch only one view leave
  STA and Verilog output disagreeing.
- Hierarchical modules are registered as cells through the
  `inDbModuleCreate`/`inDbModuleDestroy` callbacks
  (`registerHierModule`/`unregisterHierModule`).

## Callbacks (`dbStaCbk`)

- Flat pins: `inDbITermPostConnect` calls `connectPinAfter` on both the
  network and STA; `inDbITermPreDisconnect` calls `disconnectPinBefore`;
  `inDbITermDestroy` calls `deletePinBefore`. Same pattern for bterms.
- Mod pins: `inDbModITermPostConnect`/`PreDisconnect` update only the network,
  not STA; the STA graph is driven by the flat iterm callbacks.
- `inDbNetDestroy` deletes the STA net; `inDbModNetDestroy` deletes only the
  network's view of it.
- `inDbInstCreate` calls `makeInstanceAfter`; `inDbInstDestroy` runs after the
  iterms were destroyed and calls `deleteLeafInstanceBefore`. Both call
  `invalidateLevelizedDrvrVertices()`, because the cached driver-vertex list
  would otherwise hold dangling `Vertex*`.
- `inDbInstSwapMasterBefore` decides between the equivalent-arcs path
  (`replaceEquivCellBefore/After`) and the general path
  (`replaceCellBefore/After`)
  and stores the choice in `swap_master_arcs_equiv_`; it returns early when
  neither master has a Liberty cell. `inDbInstSwapMasterAfter` assumes Before
  ran for the same swap.
- `dbSdcNetwork` keeps an incremental instance-path map updated by the
  instance create/destroy/rename/parent-change callbacks; a new kind of
  edit that changes instance paths must update or invalidate it.
- A new ODB edit API that bypasses these callbacks leaves the STA graph
  stale; a new callback must keep the network-before-STA or STA-before-
  network order its neighbors use.

## OpenSTA submodule

- `openroad/sta` changes need an OpenSTA PR and a submodule bump; prefer
  fixes in `dbSta` or the calling tool (AGENTS.md). Behavior of OpenSTA
  classes (`Sta`, `Graph`, `Search`, `Parasitics`) cannot be checked from this
  repo when the submodule is not checked out: ask rather than assert.

## Review focus

- Every `Net*`/`Pin*`/`Instance*` received from STA: can it be hierarchical,
  and does the code convert it with the right resolver?
- Callback changes: order of network vs STA updates, cached vertex lists,
  `dbSdcNetwork` path map.
- Verilog reading/writing (`dbReadVerilog.cc`, `write_verilog`): both views,
  escaped and bus names, feedthrough ports.
- Tests: Tcl tests in `test/`, C++ tests in `test/cpp/` (`TestHconn.cpp`,
  `TestHierConformance.cpp`, `TestHierStructural.cpp`, `TestReadVerilog.cpp`,
  `TestWriteVerilog.cpp`, `TestDbSta.cc`).
