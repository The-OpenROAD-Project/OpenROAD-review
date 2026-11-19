---
title: odb (OpenDB)
paths: ["openroad/odb/**"]
symbols: ["dbModNet", "dbModITerm", "dbModBTerm", "hierarchicalConnect", "insertBufferBeforeLoads", "insertBufferAfterDriver"]
---
# odb: maintainer notes

OpenDB is the single in-memory database every tool shares. Public classes
are in `include/odb/db.h` (`dbX`); private storage classes are `_dbX` in
`src/db/dbX.h`. A public `dbX*` is the `_dbX*` cast; methods cast `this`.

## Object storage and identity

- Objects live in paged tables (`dbTable<T>`, `src/db/dbTable.h`/`.inc`).
  Pages never move, so a pointer stays valid until the object is destroyed.
  `dbTable::create` pops the free list first, so a destroyed slot is reused
  by the next create of that type: a stale pointer or id then names a
  different live object, and `dbObject::isValid()` returns true for it.
- `dbObject::getId()` is unique per table, not per database; objects of
  different types, or of the same type under different owners (two masters'
  mterms), share ids. The README calls the OID stable across save/restore.
- `odb::PtrSet`/`odb::PtrMap` (`include/odb/PtrSetMap.h`) order with
  `compare_by_id`, which compares ids and then owners, never object types.
  Mixing types with the same owner in one set (`odb::PtrSet<dbObject>` of
  `dbITerm`s and `dbBTerm`s, both owned by the block) treats equal ids as the
  same key.
- `Rect::area()` and `dbMaster::getArea()` return `int64_t`;
  `dbMaster::getWidth()`/`getHeight()` return `uint32_t`. DBU coordinates
  are `int` (`docs/contrib/DatabaseMath.md`). `dbBlock::micronsToDbu` rounds.

## dbSet

- `dbSet<T>` is an input-iterator view over either a table (iterates by id)
  or a parent's intrusive list (for example `dbNet::getITerms()` follows
  `next_net_iterm_`). `size()` walks the set; `empty()`, `hasMoreThan(n)` and
  `hasExactly(n)` stop early.
- Changing membership while range-iterating is unsafe: `dbITerm::connect`
  rewrites the current iterm's next link. Copy to a `std::vector` first, or
  for table sets use the iterator form `itr = dbX::destroy(itr)`, which
  returns the next iterator.
- `dbInst::swapMaster` re-sorts the instance's iterms and invalidates any
  `dbSet<dbITerm>::iterator` (documented in `db.h`).

## Destroy, dont_touch and callbacks

- `dbInst::destroy` disconnects and destroys its iterms (firing
  `inDbITermDestroy` for each) and then fires `inDbInstDestroy`.
  `dbNet::destroy` disconnects its iterms and fires `inDbNetDestroy`.
- dont_touch is enforced by `Logger::error` inside ODB: destroying,
  swapping the master of, or connecting/disconnecting iterms of a dont_touch
  instance, and destroying or (dis)connecting a dont_touch net, all throw.
  Callers that may meet protected objects must check `isDoNotTouch()` first.
- `dbBlockCallBackObj` (`include/odb/dbBlockCallBackObj.h`) lists every
  event. Registration is `addOwner(block)`/`removeOwner()`; the destructor
  removes the owner. Events fire from inside the mutating ODB call, so a
  callback sees a half-edited state.
- Mod-net edits are silent: `dbITerm::connect(dbModNet*)`,
  `dbITerm::disconnectDbModNet()` and `dbBTerm::connect(dbModNet*)` fire no
  callback. `dbModITerm` and `dbModBTerm` connects do fire their own
  `inDbModITerm*`/`inDbModBTerm*` events.
- `dbInst::swapMaster` writes its journal entry and fires
  `inDbInstSwapMasterBefore` before it checks mterm equivalence; on the
  `return false` paths (different mterm count or names) no
  `inDbInstSwapMasterAfter` fires. Callers must check the return value.
- `dbBTerm::disconnect()` drops the mod net only when a flat net is
  connected; `disconnectDbModNet()` drops it unconditionally.

## Hierarchy

- `dbDatabase::hasHierarchy()` is set by `link_design -hier`. Then each
  `dbITerm` can carry a flat `dbNet` and a `dbModNet`; `connect(dbNet*)`,
  `connect(dbModNet*)` and `connect(dbNet*, dbModNet*)` set one or both;
  `disconnect()` drops both on a `dbITerm`.
- Buffer insertion with hierarchy goes through `dbNet::insertBufferBeforeLoad`,
  `insertBufferAfterDriver`, `insertBufferBeforeLoads` and
  `hierarchicalConnect` (all in `src/db/dbInsertBuffer.cpp`), which punch
  `dbModBTerm`/`dbModITerm` ports and create mod nets as needed.
- Unique names come from `dbBlock::makeNewNetName`/`makeNewInstName` or the
  `create(..., dbNameUniquifyType, ...)` overloads. Name-collision and
  consistency checks: `dbNet::checkSanityNameCollision`,
  `dbModNet::checkSanityNameCollision`, `dbNet::checkSanityModNetConsistency`.
- `dbModInst::swapMaster(dbModule*)` deletes the old mod instance and its
  child instances and returns the new one.

## ECO journal

- `dbDatabase::beginEco/endEco/commitEco/undoEco/ecoEmpty/ecoStackEmpty`
  (journal in `src/db/dbJournal.cpp`). ECOs nest. Every mutating API that must
  be undoable records a journal action; a new mutating API without a journal
  entry makes `undoEco` leave that edit in place.
- Undo destroys objects created in the ECO and recreates destroyed ones via
  `create()`, restoring flags, placement and module/group/region membership
  from the log; the recreated object is a new allocation.

## Serialization and schema

- Format changes need a schema revision in `src/db/dbDatabase.h`: bump
  `kSchemaMinor`, add a named `kSchema<Feature>` constant, read the new data
  under `isSchema(kSchema<Feature>)`. Never compare `schema_minor_` to a
  number. Reading a database whose revision is newer than `kSchemaMinor` is an
  error.
- Much of `db.h` and `src/db/` is generated from
  `src/codeGenerator/schema/**/*.json` by `src/codeGenerator/generate`;
  hand-written code goes only in `User Code` blocks. A JSON field takes
  `"schema": "kSchema<Feature>"` for the read guard. CI checks that the
  generated files match.
- Memory: `dbITerm`, `dbInst`, `dbNet` and shape objects are numerous; a new
  field there costs memory on every design. Flags live in packed bitfield
  structs (`flags_`).

## Review focus

- New mutating APIs: journal entry, callbacks, dont_touch check, both
  netlist views.
- New fields: schema bump and guard, generator JSON, memory cost.
- Changes to `dbInsertBuffer.cpp`: loads in different modules, top-level
  port loads, mod-net reuse, unique naming.
- Tests: C++ unit tests in `test/cpp/` (`TestInsertBuffer.cpp`,
  `TestJournal.cpp`, `TestCallBacks.cpp`, `TestDbSet.cpp`, `TestSwapMaster*`),
  Tcl/Python tests in `test/`.
