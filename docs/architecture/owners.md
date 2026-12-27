# Concept owners

Each kernel and runtime concept has one owning module. Only the owner defines or changes the concept's state;
other code calls the owner's API. A descriptor slot, an open description's engine state and a
transport token are separate concepts, each with one owner.

`bun run quality` reads this file. `tooling/owners/check.ts` resolves every production import to a
file and fails when an owner path is missing, when an owner module is imported by a file outside its
allowed callers, when a production file loads a retired import without an exemption for that exact
importer, entry and name, when a transport in "Operation sets" has an operation without both a handler and a sender, when an
exemption or known violation no longer matches the code, or when a change adds a known violation,
an operation violation or an exemption. Change this file and the code in the same pull
request.

The kernel's core is in `kernel/core-ts/` until its Rust version replaces it piece by piece. `kernel/core.ts`
and `kernel/core-install.ts` are its only doors, and a lint rule keeps every other file away from it. Nothing
new goes into that folder. What the core owns, such as processes, open files, pipes and locks, gets its rows
here with the Rust version.

Paths are relative to `packages/waffle/`. A path ending in `/` names a directory. Production files
are the package's source directories; `tests/`, `tooling/` and `scripts/` are not production.

## Parties

Callers are named by party or by glob. A file in a party may import the owner modules of every row
that lists the party. An owner's own files may always import each other.

| Party      | Files                                                                                                                                                            |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `page`     | `index.ts`, `runtime.ts`, `workspaces.ts`, `support.ts`, `programs/**`, `kernel/page/**`, `kernel/tabs/**`, `testing/filesystem.ts`, `testing/memory-machine.ts` |
| `kernel`   | `kernel/**`, `store/**`, `testing/filesystem.ts`, `testing/memory-machine.ts`                                                                                    |
| `hardware` | `browser/audio/**`, `browser/display/**`, `browser/gpu/**`, `browser/media/**`, `browser/grant-handoff.ts`                                                       |
| `tools`    | `interrupt/**`, `link/**`, `memory/**`                                                                                                                           |
| `network`  | `browser/net/**`, `preview/**`                                                                                                                                   |

## Owners

`State` is advisory: the check reports production declarations outside the owner whose names match
the pattern, as candidates for a second store, but never fails on them.

| Concept                                                       | Owner                                                                                                                                                                                                                           | Allowed callers                                                                                                    | State                                                          | Change |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------- | ------ |
| Door to the core                                              | `kernel/core.ts`, `kernel/core-install.ts`                                                                                                                                                                                      | `kernel`                                                                                                           |                                                                |        |
| The core in TypeScript                                        | `kernel/core-ts/`                                                                                                                                                                                                               | `kernel/core.ts`, `kernel/core-install.ts`                                                                         | `/^(Kernel\|SharedStore\|Terminals\|Sockets\|Epolls\|Fifos)$/` |        |
| Starting and ending the system and its Workers                | `kernel/page/system.ts`, `kernel/page/burial.ts`, `kernel/page/leave.ts`, `kernel/page/over.ts`, `kernel/page/memory-files.ts`                                                                                                                                 | `page`                                                                                                             | `/^(System\|Undertaker)$/`                                     |        |
| The page as a process: its files, pipes and children          | `kernel/page/own/`                                                                                                                                                                                                              | `page`                                                                                                             | `/^Page(Process\|Store)$/`                                     |        |
| Calls of `createRuntime()`                                    | `kernel/page/api/`                                                                                                                                                                                                              | `index.ts`, `workspaces.ts`, `programs/**`, `kernel/page/**`, `testing/filesystem.ts`, `testing/memory-machine.ts` |                                                                |        |
| Public types                                                  | `kernel/page/types/`                                                                                                                                                                                                            | `page`, `vfs/**`                                                                                                   |                                                                |        |
| Types and lifecycle of the runtime                            | `adapter.ts`, `index.ts`, `runtime.ts`, `support.ts`, `workspaces.ts`, `programs/`                                                                                                                                              | `page`, `testing/**`                                                                                               |                                                                |        |
| System calls of programs                                      | `kernel/abi/`, `kernel/calls/`, `kernel/threads/`                                                                                                                                                                               | `kernel`                                                                                                           |                                                                |        |
| Features beside the core                                      | `kernel/features.ts`, `kernel/feature.ts`, `kernel/apps/`, `kernel/devices/`, `kernel/graphics/`, `kernel/preview/`, `kernel/queued-signals/`, `kernel/semaphores/`, `kernel/shared-memory/`, `kernel/sound/`, `kernel/timers/` | `kernel`                                                                                                           |                                                                |        |
| Running a program in a Worker                                 | `kernel/worker/`                                                                                                                                                                                                                | `kernel`                                                                                                           |                                                                |        |
| Programs that run JavaScript                                  | `kernel/lane/`                                                                                                                                                                                                                  | `kernel`                                                                                                           |                                                                |        |
| Terminal screens                                              | `kernel/terminals/`                                                                                                                                                                                                             | `kernel`                                                                                                           |                                                                |        |
| Sockets that end in the page                                  | `kernel/sockets/`                                                                                                                                                                                                               | `kernel`                                                                                                           |                                                                |        |
| Waiting for the kernel on the page                            | `kernel/events/`                                                                                                                                                                                                                | `kernel`                                                                                                           |                                                                |        |
| Several tabs with one workspace                               | `kernel/tabs/`                                                                                                                                                                                                                  | `kernel`, `workspaces.ts`                                                                                          |                                                                |        |
| Files and names that come later, and the system image         | `kernel/late/`                                                                                                                                                                                                                  | `kernel`                                                                                                           |                                                                |        |
| Volume on disk: log, tree, checkpoint, rescue                 | `store/`                                                                                                                                                                                                                        | `kernel`                                                                                                           |                                                                |        |
| Rewriting programs so that they can be interrupted and forked | `interrupt/`                                                                                                                                                                                                                    | `page`, `kernel`, `link/**`, `memory/**`, `testing/**`                                                             |                                                                |        |
| Dynamic linking and Wasm plans                                | `link/`                                                                                                                                                                                                                         | `page`, `kernel`, `group/**`                                                                                       |                                                                |        |
| Memory groups                                                 | `group/`                                                                                                                                                                                                                        | `page`, `kernel`, `link/**`                                                                                        | `/^MemoryGroup(s\|Owner)$/`                                    |        |
| Shared-memory ledger                                          | `memory/reservations.ts`, `memory/charges.ts`, `memory/shared-guest-backings.ts`, `memory/program-buffers.ts`, `memory/slab-pool.ts`, `memory/eviction-plan.ts`                                                                 | `page`, `kernel`, `hardware`, `memory/**`, `group/**`                                                              | `/SharedMemoryLedger$/`                                        |        |
| Shared control allocation                                     | `memory/control.ts`, `memory/allocator.ts`                                                                                                                                                                                      | `page`, `kernel`, `hardware`, `memory/**`, `group/**`, `core/**`, `proc/**`, `browser/worker/**`                   |                                                                |        |
| Wasm memory declarations                                      | `memory/declarations.ts`, `memory/limits.ts`                                                                                                                                                                                    | `page`, `kernel`, `tools`                                                                                          |                                                                |        |
| Captured host intrinsics and `waitAsync`                      | `proc/intrinsics/`, `proc/intrinsics.ts`                                                                                                                                                                                        | `page`, `kernel`, `hardware`, `tools`, `network`, `group/**`, `core/**`, `proc/**`, `vfs/**`, `browser/worker/**`  |                                                                |        |
| Errno                                                         | `core/control/errno.ts`, `vfs/errno.ts`                                                                                                                                                                                         | `page`, `kernel`, `hardware`, `network`, `group/**`, `core/**`, `proc/**`, `vfs/**`                                | `/^[A-Z][a-z]+Errno$/`                                         |        |
| Preview 1 ABI signature inventory                             | `core/preview1-abi.ts`, `core/wasi/preview1-abi-summary.ts`                                                                                                                                                                     | `page`, `kernel`, `tools`                                                                                          |                                                                |        |
| Timezone data                                                 | `core/tz/`                                                                                                                                                                                                                      | `page`, `kernel`                                                                                                   |                                                                |        |
| Workspace archive export and import                           | `vfs/archive/`                                                                                                                                                                                                                  | `page`, `kernel`                                                                                                   |                                                                |        |
| Outbound connections, HTTP and address rules                  | `browser/net/`                                                                                                                                                                                                                  | `page`, `network`, `kernel`                                                                                        |                                                                |        |
| Preview router and service worker                             | `preview/`                                                                                                                                                                                                                      | `page`, `kernel`                                                                                                   | `/^PreviewRouter$/`                                            |        |
| Bootstrap of the page's service Workers                       | `browser/worker/`                                                                                                                                                                                                               | `page`, `hardware`                                                                                                 |                                                                |        |
| Private session and grant handoff                             | `browser/grant-handoff.ts`                                                                                                                                                                                                      | `hardware`                                                                                                         |                                                                |        |
| WebGPU replay, tickets and frame credit                       | `browser/gpu/`                                                                                                                                                                                                                  | `page`, `hardware`, `kernel`                                                                                       |                                                                |        |
| Display sessions, bindings and publication                    | `browser/display/`                                                                                                                                                                                                              | `page`, `hardware`, `kernel`, `browser/worker/**`                                                                  |                                                                |        |
| Browser audio sessions, mixer and rings                       | `browser/audio/`                                                                                                                                                                                                                | `page`, `hardware`, `kernel`                                                                                       |                                                                |        |
| Browser media service (WebCodecs)                             | `browser/media/`                                                                                                                                                                                                                | `page`, `hardware`, `kernel`, `browser/worker/**`                                                                  |                                                                |        |
| C/C++ sysroot and libc profile                                | `scripts/build-wasi-libc.sh`, `scripts/wasi-libc.json`, `cmake/waffle-toolchain.cmake`                                                                                                                                          |                                                                                                                    |                                                                |        |
| Browser test page runners                                     | `testing/page-runner/`, `testing/browser-runner-lifecycle.ts`                                                                                                                                                                   | `testing/**`                                                                                                       |                                                                |        |
| Filesystem for unit tests of products                         | `testing/filesystem.ts`, `testing/memory-machine.ts`                                                                                                                                                                            | `testing/**`                                                                                                       |                                                                |        |

The core answers the calls of programs, and the features add theirs in `kernel/features.ts`, the only
list of them. Graphics, sound, linking and memory groups are not connected to the kernel yet: their
modules are here and tested by themselves, and nothing starts them for a program.

C/C++ sysroot and libc profile: `waffle-computer/wasi-libc` builds the C sysroot and its C++
companion from the same release. `scripts/wasi-libc.json` pins both archives for each target.
`scripts/build-wasi-libc.sh` installs the C sysroot and the requested C++ libraries together.
`cmake/waffle-toolchain.cmake` configures C and C++ builds against that installation.

## Changes

What a planned change does to the owners. There are none today.

| Change | Effect |
| ------ | ------ |

## Retired imports

Production code may not load these names from these entry points. `Names` empty means the whole
module. A namespace import, an `export *`, a side-effect import or a dynamic `import()` of an entry
loads every name it retires. There are none today.

| Entry | Names | Change |
| ----- | ----- | ------ |

## Retired import exemptions

Each row is one existing edge: the importer may load exactly the listed names from the entry, or the
whole module when `Names` is empty. A row goes with the change that retires its entry. There are none today.

| Importer | Entry | Names |
| -------- | ----- | ----- |

## Operation sets

Each transport's declared operations, senders and handlers must match both ways: every declared
operation has a handler, and every sender has a handler.

Guest imports are declared in the import index of `docs/host-abi.md`. A handler is a key of an import
table in one of the handler modules. A module may answer a call in place of a later one in the list,
as `kernel/calls/imports.ts` does for `kernel/abi/imports.ts`. The index also lists the imports that
nothing answers yet. An import leaves that list in the change that builds it. Every import a guest
source here declares needs a handler or a place on that list; guests outside this repository may
call any listed import.

An operation set may leave this table only when its declaring file is gone.

| Operations             | Declared                                | Senders                                    | Handlers                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ---------------------- | --------------------------------------- | ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `runtime_proc` imports | `../../docs/host-abi.md` `runtime_proc` | `tests/fixtures/`, `../../tools/rust-sdk/` | `kernel/calls/imports.ts`, `kernel/calls/more-imports.ts`, `kernel/threads/imports.ts`, `kernel/abi/imports.ts`, `kernel/abi/today/released.ts`, `kernel/core-ts/terminals/terminal-calls.ts`, `kernel/core-ts/terminals/event-calls.ts`, `kernel/core-ts/terminals/fifo-calls.ts`, `kernel/core-ts/terminals/lock-calls.ts`, `kernel/core-ts/terminals/watch-calls.ts` `makeGuestImports`, `moreImports`, `threadImports`, `makeImports` |
| `runtime_fs` imports   | `../../docs/host-abi.md` `runtime_fs`   | `tests/fixtures/`, `../../tools/rust-sdk/` | `kernel/calls/imports.ts`, `kernel/calls/more-imports.ts`, `kernel/threads/imports.ts`, `kernel/abi/imports.ts`, `kernel/core-ts/terminals/terminal-calls.ts`, `kernel/core-ts/terminals/event-calls.ts`, `kernel/core-ts/terminals/fifo-calls.ts`, `kernel/core-ts/terminals/lock-calls.ts`, `kernel/core-ts/terminals/watch-calls.ts` `makeGuestImports`, `moreImports`, `makeImports`                                                  |
| `runtime_shm` imports  | `../../docs/host-abi.md` `runtime_shm`  | `tests/fixtures/`, `../../tools/rust-sdk/` | `kernel/shared-memory/install.ts` `sharedMemory`                                                                                                                                                                                                                                                                                                                                                                                          |
| `runtime_net` imports  | `../../docs/host-abi.md` `runtime_net`  | `tests/fixtures/`, `../../tools/rust-sdk/` | `kernel/core-ts/terminals/socket-calls.ts` `socketImports`                                                                                                                                                                                                                                                                                                                                                                                |

## Known violations

Disallowed owner imports the check reports today. Each row goes with its change; a row that no
longer occurs fails the check until it is removed. There are none today.

| Violation | Change |
| --------- | ------ |

## Operation violations

What the operation-set check reports today. Like known violations, a row that no longer occurs
fails the check until it is removed, and no change may add one. There are none today.

| Violation | Change |
| --------- | ------ |

## Reference owners (outside `packages/waffle`)

These owners live outside `packages/waffle`'s checked production set (sibling packages, repository
tools, CI actions and the site). `tooling/owners/check.ts` does not enforce caller rules on them.

| Concept                              | Owner                                                                                                                                                                                                                                     | Change                                    |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| TCP relay server and client          | `../waffle-relay/server/src/`, `../waffle-relay/src/`                                                                                                                                                                                     |                                           |
| Program preparation and optimization | `../../tools/program-build-tools.ts`, `../../tools/program-optimize.ts`, `../../tools/program-derivation.ts`, `../../tools/program-preparation.ts`, `../../.github/actions/program-optimizer/action.yml`                                  |                                           |
| Build-child teardown and test hosts  | `scripts/owned-command.ts`, `../../tools/program-wasi-command.ts`, `../../tools/program-wasi-kernel.ts`                                                                                                                                   |                                           |
| Rust command builds                  | `../../tools/rust-sdk/build.ts`, `../../tools/rust-sdk/cargo-waffle/src/main.rs`                                                                                                                                                          | [ADR 012](../adr/012-cargo-waffle-cli.md) |
| CI toolchains and fixture producers  | `../../.github/actions/setup-tools/action.yml`, `scripts/c-threads-fixture-producer.test.ts`, `scripts/build-c-thread-fixture.ts`, `scripts/build-rust-sysroot-fixtures.ts`, `scripts/fixture-sysroot.ts`, `tooling/build-gpu-fixture.ts` |                                           |
| Site facts                           | `../../site/src/components/Home.astro`, `../../site/src/data/catalog.ts`, `../../site/src/data/examples.ts`, `../../site/src/data/kernel.ts`, `../../site/src/data/metrics.ts`, `../../site/src/data/trace.ts`                            |                                           |
