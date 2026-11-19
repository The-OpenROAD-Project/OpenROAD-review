# OpenROAD hygiene checks

Report every check below as `ok`, `flag` or `n/a`, with a one-line note and,
when flagged, the file and line that triggered it. These are process and
coverage questions for the human reviewer; phrase a flag as what is missing
or what to ask, not as a bug. Use the PR title, description and diff; when
the description is not available, say what evidence would settle the check.

## tests

Every behavior change should come with a test (CONTRIBUTING.md priority 3).
Tcl/Python integration tests live in `openroad/<module>/test/` with a golden
log `<name>.ok` (plus `.defok`, `.vok`, … for `diff_file` outputs); C++ unit
tests live in `openroad/<module>/test/cpp/`. New tests should default to C++
unit tests built on `tst::Fixture`/`odb::SimpleDbFixture`
(`docs/agents/testing-strategy.md`).

Flag when:
- C++ or Tcl under `openroad/<module>/src`, `include` or the module's `.tcl`/
  `.i` changes behavior and the diff adds or changes no test and no golden
  file, and the description gives no reason (bug fixes need a regression
  test that fails without the fix);
- a test is deleted, disabled, tagged `manual`, moved from a compulsory list
  to a non-running one, or its golden is regenerated in a way that hides a
  failure (an error message or a changed count with no explanation): ask
  whether it hides a real bug;
- a new Tcl test has no `<name>.ok` and is not in `PASSFAIL_TESTS`.

OK when the change carries tests that exercise the changed path, or it is a
pure refactor with unchanged goldens and the description says so.

N/A when the PR touches no source code (docs, CI, formatting only).

## bazel-registration

Bazel is the only build system; the root `CMakeLists.txt` only errors out.
A file or test missing from `BUILD` is not built or not run in CI.

Flag when:
- a new `.cc`/`.cpp`/`.h`/`.hh`/`.i`/`.tcl` under `openroad/<module>/` is not
  listed in that module's `BUILD` (or `BUILD.bazel`) target and no `glob()`
  in the target covers it (most modules list sources explicitly; `odb`, `ppl`,
  `gui` and `web` use globs for some targets: read the target);
- a new Tcl or Python test is not added to a test list in
  `openroad/<module>/test/BUILD` that runs by default (`TESTS`,
  `COMPULSORY_TESTS`, `PASSFAIL_TESTS`, `PY_TESTS`, whichever the module's
  `ALL_TESTS` or `regression_test(...)` calls consume);
- a new C++ test file has no `cc_test` in `openroad/<module>/test/BUILD` or
  `openroad/<module>/test/cpp/BUILD`;
- new test input files (`.def`, `.lef`, `.v`, `.lib`, …) are not covered by the
  test's `data` (compare with a neighboring entry);
- a new cross-module `deps` edge creates a dependency on another module's
  implementation library where `docs/agents/coding.md` asks for an interface
  looked up through `utl::ServiceRegistry`.

OK when every new file and test appears in the relevant `BUILD` target.

N/A when the PR adds no files and no tests.

## odb-schema-revision

Any change to what OpenDB serializes needs a schema revision, so older
binaries reject newer `.odb` files and newer binaries read older ones.
The convention in `openroad/odb/src/db/dbDatabase.h`: bump
`kSchemaMinor` ("Current revision number"), add a named
`inline constexpr uint32_t kSchema<Feature> = <new value>;` with a comment,
and guard the read side with `isSchema(kSchema<Feature>)` in
`operator>>(dbIStream&, ...)`. For generated classes the field in
`openroad/odb/src/codeGenerator/schema/**/*.json` carries
`"schema": "kSchema<Feature>"`, and the generated C++ is regenerated with
`openroad/odb/src/codeGenerator/generate` (CI fails if it is stale).

Flag when:
- a member is added, removed, retyped or reordered in a private `_dbX`
  class in `openroad/odb/src/db/*.h`, or `operator<<(dbOStream&, ...)` /
  `operator>>(dbIStream&, ...)` changes, or a schema JSON field is added or
  changed, and `kSchemaMinor` is not bumped;
- `kSchemaMinor` is bumped without a new named `kSchema...` constant, or the
  new field is read without an `isSchema(...)` guard (or JSON `"schema"`
  key);
- a schema JSON file changes but the generated `.h`/`.cpp` in
  `openroad/odb/src/db/` or `openroad/odb/include/odb/db.h` do not, or
  generated sections are edited by hand without a JSON change;
- a field is added to a heavily instantiated object (`_dbITerm`, `_dbInst`,
  `_dbNet`, `_dbBTerm`, wire and shape objects): ask about the memory cost.

OK when the bump, constant, guard and regenerated code are all present.

N/A when nothing under `openroad/odb/src/db/`, `openroad/odb/include/odb/`
or `openroad/odb/src/codeGenerator/` that affects serialization changes.

## opensta-submodule

`openroad/sta` is the OpenSTA submodule. A change there takes a PR in the
OpenSTA repository followed by a submodule update here; fixes belong in
OpenROAD code (`openroad/dbSta/`, `openroad/rsz/`, …) unless there is a good
reason (AGENTS.md).

Flag when the diff changes the `openroad/sta` gitlink (a `Subproject commit`
line) or any file under `openroad/sta/`: ask whether the OpenSTA change is
merged upstream, what it changes, and whether the fix could live in OpenROAD
instead. Also flag a gitlink change that the description does not mention.

OK when the bump is described and points at a commit merged in the OpenSTA
repository.

N/A when `openroad/sta` is not touched.

## qor-impact

Changes that can move placement, routing, timing, power or area need
validation on real designs across designs and technologies; maintainers
trigger those CI runs (CONTRIBUTING.md priority 2). Flow-level limits live in
`test/*.metrics_limits`.

Flag when:
- decision logic changes in a QoR-bearing module (`gpl`, `dpl`, `mpl`,
  `ppl`, `grt`, `drt`, `cts`, `rsz`, `est`, `dbSta` timing paths, `pdn`,
  `ifp`, `tap`, `rcx`, `pex`) and the description has no QoR evidence: ask
  "Does this have a QoR impact? Which designs and technologies were run?";
- goldens show changed numbers (wirelength, slack, buffer or cell counts,
  utilization, DRC counts) without explanation;
- a `test/*.metrics_limits` file is loosened;
- an improvement is claimed from a single design.

OK when the change is QoR-neutral by construction (refactor, logging,
messages, error handling, tests only) or the description reports results
across several designs and technologies.

N/A when no QoR-bearing module changes.

## messages

Logger message IDs are unique per tool (`docs/contrib/Logger.md`). The
`//:dup_id_test` target runs `etc/find_messages.py`, which flags a duplicate
literal `(TOOL, id)` pair; it counts only literal IDs, so an ID passed through
a named constant is reused deliberately for one message emitted from several
sites (`docs/agents/coding.md`).

Flag when:
- a new `logger_->info/warn/error/critical(TOOL, id, ...)` or Tcl
  `utl::info/warn/error TOOL id ...` reuses an ID already used for a
  different message in that tool (grep the module for `TOOL, id`), including
  through a named constant;
- a new Tcl `utl::warn` or `utl::error` passes only a message (it reports as
  `UKN-0000`);
- a new user-facing message uses `logger_->report` or `debugPrint` where a
  warning or error with an ID is meant, or uses `std::cout`/`printf`/`puts`
  instead of the Logger.

OK when every new message has a fresh ID in its tool.

N/A when the PR adds or changes no messages.
