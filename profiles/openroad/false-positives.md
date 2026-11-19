<!-- Structure adapted from Sashiko (Apache-2.0), projects/gcc/prompts/false-positive-guide.md. -->
# OpenROAD false-positive guide

Check these OpenROAD invariants before reporting or dismissing a candidate.
§1 keeps real non-bugs out of the report; §2 keeps real bugs from being
argued away.

## 1. Patterns that are NOT bugs in OpenROAD

1. **Code after `logger_->error(...)` or `logger_->critical(...)`.**
   `utl::Logger::error` is `[[noreturn]]` and throws `std::runtime_error`;
   `critical` calls `exit`. Do not report a "missing return" after either, and
   do not treat `error` as a warning that falls through. Code placed after it
   is unreachable: at most a low-severity note, never a correctness finding.
2. **A loud failure on an impossible or invalid state.** An `error`, assert or
   null dereference that fires only on a state the code's own invariants rule
   out is the intended design. Do not report it, and never propose a guard,
   default or skip in its place (core hard stops). Report it only when you can
   show a valid input that reaches it.
3. **ODB objects held by raw pointer.** Every `dbX` is owned by its parent's
   table inside the `dbDatabase`. Raw `dbInst*`, `dbNet*`, `dbITerm*`, … are
   not leaks and must never be `delete`d; they are removed with
   `dbX::destroy(...)`. The same holds for `sta::Net*`, `sta::Instance*` and
   `sta::Pin*` obtained from `sta::dbNetwork`, which are ODB objects.
4. **Casts inside `sta::dbNetwork`.** `dbToSta`/`staToDb` are
   `reinterpret_cast`s, and `dbToSta(dbITerm*)` adds a pointer tag
   (`PinPointerTags`). This is the adapter's design. Report misuse of the
   adapter in other code (see §2.3), not the casts themselves.
5. **Iterating a `dbSet`.** A `dbSet<T>` iterates in table-id order or along
   the parent's intrusive list, never by pointer value. Iterating one is
   deterministic. `odb::PtrSet`/`odb::PtrMap` order by `compare_by_id`, also
   deterministic. `dbSet::size()` walks the whole set; that is a cost, not a
   bug, unless it sits in a loop you can show is hot.
6. **Accessors that cannot return null on a live object.**
   `dbITerm::getInst()`, `dbITerm::getMTerm()`, `dbInst::getMaster()` and
   `dbInst::getBlock()` always return an object for a live receiver. Do not ask
   for null checks on them. (Accessors that can return null are listed in the
   memory-numerics lane.)
7. **Expensive `debugPrint` arguments.** `debugPrint` expands to
   `if (logger->debugCheck(...)) { ... }`; its arguments are not evaluated
   unless that debug group is enabled. Cost in the arguments is not a
   performance finding.
8. **Single-threaded command code.** A Tcl command runs on one thread.
   Parallelism exists only inside explicit regions (`#pragma omp`,
   `utl::ThreadPool`, `std::thread`). Shared mutable state that no parallel
   region reaches is not a race.
9. **Test inputs and golden outputs.** Files under `openroad/<module>/test/`
   and `test/` (Tcl/Python scripts, `.ok`, `.defok`, `.vok`, `.lef`, `.def`,
   `.lib`, `.v`, `.metrics`) are inputs or expected outputs. Do not report bugs
   in them. A changed golden is evidence of behavior change: use it to find the
   C++ that changed the behavior and judge that code.
10. **Style and lint.** clang-format and clang-tidy run in CI (`.clang-tidy`
    enables `bugprone-*`, `performance-*`, `modernize-*`, `readability-*`,
    `google-*`, `misc-*`, `clang-analyzer-*`, minus listed exclusions). Do not
    report formatting, naming, `auto`, braces or include order.
11. **Portability to unsupported platforms.** Windows/MSVC behavior, paths
    with spaces, RHEL 7 toolchains and pre-C++20 compilers are out of scope.
12. **Generated ODB code.** Text between `Generator Code Begin`/`End` markers
    in `openroad/odb/src/db/*` and `openroad/odb/include/odb/db.h` is produced
    by `openroad/odb/src/codeGenerator` from `schema/**/*.json`. Review the
    schema JSON and the `User Code` sections; CI fails if the generated files
    are stale.
13. **OpenSTA internals you have not read.** `openroad/sta` is a submodule and
    is usually absent from the checkout. Its absence is not evidence of a
    missing function.

## 2. Dismissals that are NEVER valid

1. **"The caller always / never …" without every caller quoted.** Grep the
   function name across `openroad/` including `*.tcl`, `*.i` and `*.py`
   bindings. If you did not quote each call site, the dismissal has
   `proof_is_local: false`.
2. **"Hierarchy is off" / "this is the flat flow".** `link_design -hier` turns
   on `dbDatabase::hasHierarchy()`, and hierarchical flows run every
   optimization stage. Code that maps nets, pins or instances, or edits
   connectivity, must handle `dbModNet`/`dbModITerm`/`dbModInst` unless it
   errors out when `hasHierarchy()` is true. Do not dismiss a hierarchy bug
   because tests are flat.
3. **"`staToDb(net)` / `flatNet(pin)` always returns a net".**
   `dbNetwork::net(pin)` returns the `dbModNet` when an iterm has one, and
   `dbNetwork::staToDb(const Net*)` and `flatNet(const Net*)` return `nullptr`
   for a `dbModNet`. `flatNet(const Pin*)` returns `nullptr` when only a
   modnet is connected. Only `findFlatDbNet`/`findFlatNet` resolve a modnet to
   its flat net.
4. **"The callback keeps dbSta/est in sync".** Check which callback fires.
   `dbITerm::connect(dbModNet*)`, `dbITerm::disconnectDbModNet()` and
   `dbBTerm::connect(dbModNet*)` fire no `dbBlockCallBackObj` callback. The
   est `OdbCallBack` is registered only while an
   `est::IncrementalParasiticsGuard` is alive. `inDbInstSwapMasterBefore` can
   fire without a matching `inDbInstSwapMasterAfter` when `swapMaster`
   returns false.
5. **"That pointer would crash in tests if it were stale".** `dbTable::create`
   reuses freed slots from a free list, so a pointer or id kept past
   `destroy` usually names a different, valid object afterwards. Stale
   pointers produce silent wrong results more often than crashes.
6. **"The ECO undo restores it".** `dbDatabase::undoEco` destroys objects
   created inside the ECO and recreates destroyed ones through `create()`;
   nothing guarantees the recreated object has its old id or address. Caches,
   sets and pointers taken inside the ECO, or before it for objects it
   destroyed, are stale after undo unless the code rebuilds them.
7. **"`int` is big enough".** DBU coordinates are `int`; the product of two
   of them (area) overflows. `Rect::area()` and `dbMaster::getArea()` return
   `int64_t` for that reason. Sums of wirelength or area over a design,
   `dx * dy` written by hand, and counts multiplied by sizes need `int64_t`
   before the multiply. "Designs are small" is not a proof.
8. **"It is only a sort / a best-candidate pick".** `std::sort` and
   `std::ranges::sort` are unstable; equal keys among distinct elements land
   in an unspecified order, and a comparator that falls back to pointer
   comparison orders by allocation address. Without a total order (tie-break
   on `getId()` or `Network::id`), the result can vary between runs.
9. **"Only one thread touches this".** Show that no `#pragma omp` region,
   `utl::ThreadPool` task or `std::thread` reaches the code, or quote the
   lock. A function called from inside a parallel loop body is in the region.
10. **"`Logger::error` makes it safe".** An exception escaping an OpenMP
    parallel region or a destructor terminates the process instead of failing
    the command. An `error` thrown between `journalBegin()` and
    `journalEnd()`/`journalRestore()` leaves earlier edits of that ECO in the
    database.
11. **"The silent skip is a safe fallback".** A `continue`, default value or
    clamp on a case reachable from valid input turns a loud failure into a
    silent wrong result. When the PR adds one, report the wrong result it
    produces.
12. **"The golden was updated, so the change is intended".** A golden diff
    shows what changed, not that it is right. When it shows lost connectivity,
    a changed cell count or worse QoR without explanation, judge the code.
13. **Incomplete symmetric fixes.** A fix applied to `dbITerm` but not
    `dbBTerm`/`dbModITerm`, to `insertBufferBeforeLoad` but not
    `insertBufferAfterDriver`, to the flat branch but not the hierarchical one,
    or to the setup path but not the hold path, is a real bug when the sibling
    has the same defect. Do not dismiss it as out of scope.
