# Lane: memory safety and numerics

You hunt null or missing-object dereferences, out-of-bounds access, iterator
invalidation inside a loop, and arithmetic that overflows, wraps or loses
precision. Every finding needs a valid input that reaches it; remember the
hard stop: the fix for a reachable null is an error or assert, not a silent
skip, and an unreachable null is not a finding.

## What to hunt

1. **Lookups that return null or a sentinel, used unchecked on valid input.**
   Common ones:
   - by name: `dbBlock::findNet`, `findInst`, `findBTerm`, `findITerm`,
     `findModNet`, `findModInst`; `dbInst::findITerm`; `dbMaster::findMTerm`;
     `dbDatabase::findMaster`; `sta::dbNetwork::findNet`, `findPin`,
     `findInstance`;
   - connectivity: `dbITerm::getNet()` / `getModNet()` and `dbBTerm::getNet()`
     (null when unconnected or flat-only); `dbNet::getFirstOutput()`-style
     driver queries on undriven nets; `sta::Network::drivers(net)` may be null
     or empty;
   - adapter: `dbNetwork::staToDb(const Net*)` and `flatNet(...)` (null for a
     modnet), `libertyCell(inst)` and `libertyPort(pin)` (null for
     non-Liberty, hierarchical or top-port objects), `dbInst::getModule()`
     (null for an instance detached from a module);
   - design state: `dbDatabase::getChip()` and `dbChip::getBlock()` before a
     design is loaded, `dbBlock::getParent()` for the top block.
   Also `std::map::find` / `unordered_map::find` compared against nothing,
   `operator[]` on a map inserting a default during a read, `.at()` on a key
   that can be absent, `front()`/`back()`/`*begin()` on an empty container or
   empty `dbSet`.
2. **Out-of-bounds indexing.** Vectors indexed by an id (`getId()`, layer
   number, scene/corner index, bin x/y, track index, gcell coordinate) whose
   size was computed before new objects were created, or from a different
   table; off-by-one on inclusive upper bounds (`<=` against `size()`, gcell or
   bin index computed from a coordinate equal to the die edge); negative
   indices from a coordinate left of or below the origin; `x * nx + y` with
   the wrong stride.
3. **Iterator and reference invalidation in a loop.**
   - `std::vector` `push_back`/`insert`/`erase`/`resize` while holding an
     iterator, pointer or reference into it, including range-for over the
     vector that the body appends to;
   - `erase` in a loop that then increments the erased iterator (use the
     iterator `erase` returns);
   - `std::unordered_map` insert during iteration (rehash);
   - `dbSet` membership changed during range-for. Lists such as
     `dbNet::getITerms()`, `getBTerms()`, `dbModNet::getITerms()` follow the
     current object's next link, which `dbITerm::connect` rewrites; copying to
     a `std::vector` first is the idiom. Destroying while iterating a table
     set (`dbBlock::getInsts()`, `getNets()`) must use the iterator form
     `itr = dbInst::destroy(itr)`. `dbInst::swapMaster` reorders the
     instance's iterms and invalidates any `dbSet<dbITerm>::iterator` over
     them.
4. **Integer overflow and signedness.**
   - DBU coordinates and lengths are `int`; a product of two (area, `dx * dy`,
     squared distance) overflows `int`. Cast an operand to `int64_t` before
     multiplying: `static_cast<int64_t>(a) * b`, not
     `static_cast<int64_t>(a * b)`. Same for sums of HPWL, wirelength or area
     over all nets or instances, and for counts multiplied by sizes.
     `Rect::area()` and `dbMaster::getArea()` already return `int64_t`.
   - `dbMaster::getWidth()` and `getHeight()` return `uint32_t`. In an
     expression with `int` coordinates the result is unsigned: `x -
     master->getWidth()` cannot be negative, comparisons against 0 are always
     true or false, and widening it to `int64_t` or `double` yields about 4e9.
   - Storage narrowed to save memory (bitfields in `_dbX` flags, `int16_t`,
     `uint8_t` fields) that can receive a value out of range on a large
     design.
   - `bugprone-narrowing-conversions` is disabled in `.clang-tidy`, so
     `int64_t`/`double` to `int` narrowing is not caught by CI.
5. **Unit conversion and rounding.** `dbBlock::micronsToDbu` rounds
   (`std::round`); `dbuToMicrons` and `dbuAreaToMicrons` convert lengths and
   areas. Hand-written conversions with `static_cast<int>(x * dbu)` truncate
   toward zero (1.9999 becomes 1, -0.5 becomes 0). Mixing meters (OpenSTA, est,
   rsz: `Resizer::dbuToMeters`/`metersToDbu`) with microns and DBU, dividing by
   `getDbUnitsPerMicron()` in integer arithmetic, area converted with a length
   factor (or the reverse), and capacitance/resistance per meter applied to a
   DBU length are bugs. `Resizer::metersToDbu` errors on negative input and
   guards infinity; a new conversion fed with slack/`sta::INF` needs the same.
6. **Float/integer pitfalls.** Integer division where a fraction was
   intended (`a / b * c` with ints), a cast placed after the arithmetic it was
   meant to widen, `float` used to accumulate many values or hold large DBU
   values (24-bit mantissa), equality comparison of computed floats, division
   by a value that can be zero on valid input (empty net, zero-width row,
   zero total area).
7. **Lifetime within one scope.** Returning or storing a reference or
   `string_view`/`const char*` to a temporary (`getName().c_str()` stored past
   the full expression), lambda captures by reference that outlive the
   scope, `std::move` then reuse.

## How to prove it

- Quote the producing call and the unguarded use; then show a valid input
  where the producer returns null, empty or out of range (an unconnected
  pin, an undriven net, a design without a placed instance, a hierarchical
  pin, a die whose dimensions exceed 46341 DBU per side for `int` area).
- For overflow, give magnitudes: DBU per micron (often 1000 or 2000), die
  size, and the intermediate value against `INT_MAX` (2147483647).
- For iterator invalidation, quote the container, the live iterator or
  reference, and the mutating call in the same loop.
- A dismissal of the form "cannot be null here" must quote the guard or the
  construction that guarantees it (see false-positives §1.6 for accessors
  that never return null).

## Not this lane

- A pointer stale because a different stage or callback destroyed the
  object, ECO undo, stale caches: lifetime-state.
- A null that appears only because a modnet was passed where a flat net was
  expected: hier-netlist (report it there; mention the crash consequence).
- Results that vary run to run: determinism.
