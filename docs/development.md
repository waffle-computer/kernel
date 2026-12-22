# Development

How to build, check and change Waffle. For using it, start with [Getting started](getting-started.md).

The repository root is a private Bun workspace. `packages/waffle` contains
`@waffle-os/runtime`. Browser and Bun imports resolve to TypeScript. Node
imports resolve to generated files. See [architecture](architecture.md).

## Set up

You need [Bun](https://bun.sh) and the Rust toolchain pinned in `rust-toolchain.toml`. Building the network module or wafflify for WebAssembly also needs `rustup target add wasm32-unknown-unknown`. CI uses Bun 1.4.4. From the repository root:

```sh
bun install --frozen-lockfile
bun install --cwd site --frozen-lockfile
bun run prepare:package
```

`bun run build:network` builds the Rust Wasm and its translated ArrayBuffer factory with pinned npm Binaryen 132 invoked by Bun. `bun run size:network` measures its Wasm and JavaScript artifacts. Native and compiled-module tests run with `WAFFLE_TCP_MODULE=$PWD/packages/waffle/browser/net/network.wasm bun run test:network:rust`.

`bun run --cwd packages/waffle tooling/build-network.ts --verify` checks the artifact against all producer inputs, both SHA-256 checksums and the 136-slab allocator trace without running Cargo or the translator. CI restores this artifact outside `packages/waffle/dist/` and sets `WAFFLE_NETWORK_PREBUILT=1`, so missing, stale or corrupt assets fail before dist changes rather than building again.

`bun run prepare:package` writes the Node entry points under `packages/waffle/dist/`. `packages/waffle/dist/` is ignored, and CI fails if `git ls-files packages/waffle/dist` lists anything.

The compiler pin lives in `packages/waffle/tooling/network-translator/{package.json,bun.lock}`, outside consumer dependencies. Raw source preparation provisions it into `WAFFLE_TOOL_CACHE` or the platform user cache; prepared archives carry both forms and require no compiler/download. The install drops a registry download that sends nothing for about ten seconds and lets Bun retry it, instead of waiting out its five-minute default. Set `BUN_CONFIG_HTTP_IDLE_TIMEOUT` to keep a different limit, for example behind a slow mirror or proxy. Published tool directories are immutable: corrupt ones fail and must be removed manually when unused. Concurrent cold producers validate and reuse the winner. The separate native Binaryen 133 optimizer is unchanged. The network producer runs `bun tooling/network-source-smoke.ts` to test truly raw source without ancestor dependencies; set `WAFFLE_RAW_SOURCE_SCRATCH_ROOT` to an isolated data-drive directory if needed.

[Virtual network allocation contract](network-module.md#virtual-network-allocation) explains the conditional allocator bound, complete current-artifact trace and source identity.

## Check your change

Run the local checks from the repository root. [Quality gates](quality.md) explains which checks CI selects for a change.

```sh
bun run quality
bun run test
bun run size
```

- `bun run quality` runs lint, format check, three TypeScript configurations, the landing site's type check, unused-code detection, duplicate detection and the probes that prove each gate fails when it should. [Quality gates](quality.md) lists what each one covers.
- `bun run test` runs the unit tests and gives each test 30 s, unless it sets its own limit, before it counts as hung. CI uses the same limit. To run one file, pass its path: `bun test packages/waffle/tests/runtime-ergonomics.test.ts`.
- `bun run size` measures the core, VFS guest adapter, OPFS I/O Worker, kernel Worker, process bundle, workspaces and preview entry. The kernel Worker rows show what OPFS loads on a page, after the first rooted handle, after the first guest, and for the install union with the page code and guest adapter. Each flow counts the static imports of its entry and selected dynamic entries once. Bun builds minified browser ESM and uses code splitting for flow rows. JavaScript is measured with gzip level 9.
- `bun run size:gpu` measures the gzip sizes of the display owner, split display service (static dependency closure without lazy WebGPU replay), GPU guest, and full display/GPU service bundles. CI combines the four measurements in the core job summary and compares each result with the pull request merge base.
- `bun run --cwd packages/waffle format` rewrites files that `bun run format:check` rejects. The formatter covers every page in `docs/`, so run it after editing Markdown.
- `bun run test:ci` checks which paths trigger which CI jobs.
- `bun run check:tools` and `bun run test:tools` type-check and run the kernel tool and release script tests (`scripts/runtime-release.test.ts`, `scripts/npm-release-archive.test.ts`, `tools/node-scripts.test.ts`, `tools/linked-artifacts.test.ts`, `tools/program-build-tools*.test.ts`, `tools/wafflify-measure.test.ts`, and `tools/program-release-smoke.test.ts`).
- `bun run test:program-sdk` runs the provisioned program SDK tests (optimizer, name-section stripping, derivation, Wafflify CLI, and WASI command harness) with `WASI_SDK_PATH` and `WASM_OPT`.
- `bun run smoke:programs` runs the SHA-256-pinned live program release smoke (`tools/program-release-smoke.ts`) against published `waffle-program-release/5` artifacts on `packages.waffleos.dev` using the local runtime.
- `bun run --cwd packages/waffle test:node-host` packs the runtime, installs the archive into a scratch project and runs the Node host conformance cases (`tests/node-host/cases.ts`) with Node 26. It reuses the process-group and TTY fixtures the Bun and browser suites run, so every service starts from the installed package's Worker entries.

Upstream WASI program recipes (`coreutils`, `findutils`, `grep`, `ripgrep`, `sed`, `awk`, `diffutils`, `jq`, `tar`, `git-wasi`, and `python`) live in [`waffle-computer/build-recipes`](https://github.com/waffle-computer/build-recipes), which consumes `@waffle-os/runtime/tooling` and the static `wafflify` CLI.

### Replay a property test

Tests import fast-check from `@shaulavo/standards/dist/fast-check.js`. Run the failing file with
the same lockfile, for example `bun test packages/waffle/tests/pipe-pages.test.ts`. Each property
has a fixed seed. To jump to the reduced case, temporarily set `seed` and `path` in that test's
`fc.assert` options to the values in the failure report and add `endOnFailure: true`. Keep the
generator and its other options unchanged. Once you understand the failure, save the case as
a regression test and remove the replay options.

### Simulate crashes from a seed

`tools/waffle-sim/` runs shipped TypeScript inside one Bun process on a virtual clock. Every page
and Worker gets its own module state and only the browser globals on `allowlist.ts`. A 64-bit seed
decides the workload, the order of events, the delays and the faults, so one seed always gives the
same run. The suites live in `packages/waffle/tests/sim/`:

- `diskfs` drives the disk driver with overlapping changes on a slow, failing disk.
- `diskfs-host` drives the kernel host through the page client, with every message scheduled. Every
  change, answer and refusal has to fit what the page asked for.
- `opfs-workspaces` makes, fills, reads and removes workspaces from two tabs of a simulated browser.
- `opfs-runtime` boots the filesystem of two tabs, with its Workers and a program on a lane, hides and
  shows the pages, and disposes them.
- `tabs` opens up to four pages that share a workspace, each with the shipped presence and a stand-in for
  the kernel. At most one may lead, and once nothing goes wrong any more every visible page leads or
  follows.
- `mirrors` shares terminals of a leading page with its followers, which read slowly, resize and leave.
- `tabs-storage` does what `tabs` does, with the whole filesystem behind each page.

The first two check what a crash would leave before and after every disk request that writes. The
OPFS suites kill Workers and pages, clear the site's data, fill the storage, and free the files of a
stopped Worker late, as Firefox can. `opfs/create-crashes.sim.ts` and `opfs/boot-crashes.sim.ts` crash
the first create and the first boot at their storage steps.

The `tabs` suites also suspend pages, put them into the back/forward cache, keep them busy, and run two
versions of the app side by side. `tabs/known-defects.ts` lists what they allow for because the kernel
does not handle it yet.

```sh
bun run sim --seeds 0..99 --jobs 2          # search a range of seeds
bun run sim --suite diskfs --seed 0x40      # repeat one seed
bun run sim --suite diskfs --mutant early-sync   # put a known defect in and expect it to be found
bun run sim --trace failure.min.jsonl       # repeat a recorded run, event for event
bun run test:sim                            # the short sample of everything, as CI runs it
bun run test:sim:full                       # every crash step, more seeds, and a search for each defect
```

`test:sim` also runs the simulator's own tests. It plants every known defect, but tries only a few seeds
for each: those in `shownBy` next to the defect, or else the first three. It crashes at one step of
each kind. When a change to the kernel moves what a seed does, the sample searches further by itself, so it
gets slower and still passes. `test:sim:full` crashes at every step, runs 400 seeds of each suite, searches
for each defect from seed 0, and fails for a seed in `shownBy` that no longer shows its defect. Run it after
a change to the simulator, its suites or the storage code.

A failure names the promise that broke. The command prints two traces: the run of the seed, and
the smallest case that fails in the same way. `--trace` stops at the first line that differs. The
top line names the build, so a trace only replays on the code that made it. Its seed and input still
show the case after the code changes.

A campaign also fails when a declared check never ran or a declared rare state was never reached.
When a program needs another browser global, add it to `allowlist.ts` together with its simulated
version. Never let a program reach the host.

## Run the browser suites

Install the Playwright engines once. Run the storage and process suites from the repository root.
Pass a single engine name to narrow a run.

```sh
bunx playwright install chromium firefox webkit
bun packages/waffle/testing/storage-browser-runner.ts chromium firefox webkit
bun packages/waffle/tests/process-recycling-browser-runner.ts chromium firefox webkit
```

The runners remove their browser profiles when they finish. To store them on disk, set
`STORAGE_SCRATCH_ROOT`, `PROCESS_SCRATCH_ROOT` and `NETWORK_SCRATCH_ROOT` to a short, writable
directory. On Linux, keep the resolved storage path within 27 bytes for the full matrix.

For iOS Safari, enable WebDriver, export `IOS_UDID` to the simulator identifier and pass an absolute
result path outside the scratch directory. Use HTTPS or loopback HTTP for Safari performance runs
because remote HTTP changes Safari's JIT policy.

```sh
bun packages/waffle/testing/storage-browser-runner.ts ios-safari --result "$PWD/storage.json"
bun packages/waffle/tests/process-recycling-browser-runner.ts ios-safari --result "$PWD/process.json"
```

### Run the complete notification command

The notification runner keeps all nine original lifecycle scenarios in one page. Its stock
command uses Chromium and runs once in the serial portion of the CI runtime job, without engine arguments.

```sh
bun packages/waffle/tests/notification-browser-runner.ts
STORAGE_SCRATCH_ROOT=/absolute/scratch/root \
  bun packages/waffle/tests/notification-browser-runner.ts ios-safari --result /absolute/result.json
```

The native command uses the existing page-owned host and the same scenario functions.
It retains the complete result before page retirement. Normal reporter controls check
original assertion failures and copied results. Desktop controls do not establish native
Safari acceptance.

### Run the bootstrap arrival controls

The no-guest bootstrap arrival controls run with
`bun packages/waffle/tests/bootstrap-arrival-browser-runner.ts webkit` and in the serial portion
of the CI runtime job. A held arrival response must settle before the native driver admits observation
and the next navigation. Missing arrival and real transport failure remain startup failures.

### Run the complete compiled GPU async command

The GPU async runner requires the existing normal producer output in `GPU_FIXTURE_DIR`.
It verifies receipt freshness and artifact bytes against this checkout before consumption.
It never builds or repairs a fixture. Desktop Chromium retains the designated SwiftShader flags.

```sh
GPU_FIXTURE_DIR=/absolute/path/to/fixture GPU_SCRATCH_ROOT=/absolute/scratch/root \
  bun packages/waffle/tests/gpu-async-browser-runner.ts chromium
GPU_FIXTURE_DIR=/absolute/path/to/fixture STORAGE_SCRATCH_ROOT=/absolute/scratch/root \
  bun packages/waffle/tests/gpu-async-browser-runner.ts ios-safari --result /absolute/result.json
```

The native command uses the supported page-owned host and runs the same complete command
with one runtime, the original negative controls and lifetime scenarios. It measures the
actual qualification Worker first. An observed unsupported adapter remains
`status: "unsupported", compiledGuest: false`, not compiled acceptance.
Playwright WebKit is not actual Safari qualification.

### Run the threads fixture

Set `WASI_SDK_PATH` to wasi-sdk 35 and install the pinned Rust toolchain's `wasm32-wasip1`
and `wasm32-wasip1-threads` targets. Build the fixtures once in a temporary directory.
The runners verify the compiled files before launching the guests.

```sh
fixtures=$(mktemp -d)
export THREAD_FIXTURE_DIR="$fixtures/rust" C_THREAD_FIXTURE_DIR="$fixtures/c"
bun packages/waffle/scripts/build-rust-sysroot-fixtures.ts "$THREAD_FIXTURE_DIR"
bun packages/waffle/scripts/build-c-thread-fixture.ts "$C_THREAD_FIXTURE_DIR"
bun packages/waffle/tests/threads-runtime-browser-runner.ts chromium firefox webkit
bun packages/waffle/tests/c-threads-runtime-browser-runner.ts --case pair chromium firefox webkit
```

For the full browser matrix, keep `THREAD_FIXTURE_DIR` set and build the memory group and GPU
fixtures in the same directory. Remove the temporary directory after the tests finish.

```sh
export MEMORY_GROUP_FIXTURE_DIR="$fixtures/group" GPU_FIXTURE_DIR="$fixtures/gpu"
bun packages/waffle/scripts/build-memory-group-fixture.ts "$MEMORY_GROUP_FIXTURE_DIR"
bun packages/waffle/tooling/build-gpu-fixture.ts "$GPU_FIXTURE_DIR"
bun run test:browser
```

### Run the large shared-memory guest

The runner builds `tests/fixtures/large-memory.c` with wasi-sdk 35 for 1 GiB of initial memory
and a 3.75 GiB maximum. In each browser it first checks that a 1 GiB reservation budget refuses
the guest with `ENOMEM`, then runs it under the default policy with buffers above 2 GiB.

```sh
WASI_SDK_PATH=/absolute/wasi-sdk-35 PROCESS_SCRATCH_ROOT=/absolute/scratch/root \
  bun packages/waffle/tests/large-memory-browser-runner.ts chromium
```

### Run the local TCP relay matrix

The network runner first runs the unchanged no-relay loopback cases, then the relay cases.
The relay fixture binds only loopback and owns its real TCP echo and SSLRequest targets.
It checks a worker's Bun-shaped `NetHost` calls and the shipped Preview 1 worker with page-owned
`createPreview1Network` bindings. The SSLRequest exchange is transport coverage, not a Postgres query.

```sh
NETWORK_SCRATCH_ROOT=/absolute/scratch/root bun packages/waffle/tests/network-browser-runner.ts chromium firefox webkit
```

For just the relay cases, run `packages/waffle/tests/network-relay-browser-runner.ts` with the same engines.
Use a scratch root of at most 39 bytes, so each runner's browser TMPDIR fits.
The fixture uses the same native release binary on all engines. Set `WAFFLE_RELAY_SERVER_BIN` to a
prepared binary, or let the test runner build one with the relay package's `server:build` producer.
Chromium and Firefox enable WebTransport. WebKit and iOS Safari use the WebSocket listener.

The report includes the engine version and actual carrier. Chromium and Firefox exercise the
complete WebTransport probe with fragmented open headers, forced WebSocket, and real invalid-certificate
fallback. A failure stays blocking. Playwright WebKit proves only WebSocket and is not Safari evidence.
Each case checks exact bytes, pending and terminal errors, half-close, helper and runtime disposal,
client closure, and zero remaining relay admissions and target sockets.

Safari runs the same WebSocket relay profile through the complete network command's native entry
on a separately qualified Darwin host:

```sh
NETWORK_SCRATCH_ROOT=/absolute/short/scratch \
  bun packages/waffle/tests/network-browser-runner.ts ios-safari --result /absolute/network.json
```

Desktop Safari and deployed remote UDP acceptance remain separate checks.

Reporter controls prepare their shared framework bootstrap once, then run Chromium and WebKit in separate serial commands. Each command keeps the existing ten-minute supervisor limit. An outer interruption fails the control even when an expected negative failure was already present.

### Qualify notification fairness under load

```sh
STORAGE_SCRATCH_ROOT=/absolute/scratch/root bun packages/waffle/tests/notification-fairness-browser-runner.ts chromium firefox webkit
```

This bounded command runs the shipped relay with real filesystem writes, process-pipe
traffic and network-ring records. It checks relay-local timer and control progress,
disposal during traffic, idle event-driven waits, queued and briefly empty writer queues,
and replacement-scope isolation. A blocked guest races each finite network wait with
completed unrelated filesystem writes while its wall clock jumps. Every wait must retain
the original monotonic deadline. Handshakes have ten-second hang caps; the whole command
has a two-minute supervisor. It runs once in the serial portion of the CI runtime job. Playwright WebKit is
engine coverage, not native Safari qualification.

## Inspect and prepare WebAssembly

[Inspect and prepare WebAssembly with Wafflify](contributor/wafflify.md)
covers admission reports, continuation transforms, interrupt profiles and
receipts. For guest builds, see the [Rust SDK](sdk/rust.md) and
[Wayland SDK](sdk/wayland.md).

## Check decoded fetch bodies

From `packages/waffle`, run the consumer source test against a bun-wasm checkout.
It checks that a response already decoded by the helper passes through without
another decompression step.

```sh
BUN_WASM_SOURCE=/path/to/bun-wasm bun test tests/loopback-fetch-bun-consumer.test.ts
```

The libc suite builds guest binaries with a pinned wasi-sdk and runs them under Wasmtime. See [Guest libc](wasi-libc.md) for its requirements. `bun run test:libc` runs it.

## Where things live

| Path                                                  | Holds                                                                                                    |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `packages/waffle/core/`                               | WASI adapter, descriptors, open-file state, memory helpers.                                              |
| `packages/waffle/vfs/`                                | The VFS kernel, its drivers (tmpfs, diskfs, procfs, devfs), guest lanes and kernel Worker.               |
| `packages/waffle/proc/`                               | Process ABI, supervisor, jobs, signals, pipes, worker transports.                                        |
| `packages/waffle/browser/`                            | `SharedFilesystem`, process broker, worker bootstrap. `browser/net/` has the network code.               |
| `packages/waffle/interrupt/`                          | Interrupt admission, rewriting and supervised atomic waits.                                              |
| `packages/waffle/runtime.ts`                          | `createRuntime()`: page ownership, startup, process activation and disposal.                             |
| `packages/waffle/runtime/`                            | The facade's parts: borrowed capability views, program definitions, the lazy network owner.              |
| `packages/waffle/tests/`                              | Unit tests, browser runners and fixtures.                                                                |
| `packages/waffle/testing/`                            | The published `./testing/*` helpers and the files they need. `tests/` is never published.                |
| `packages/waffle/tooling/`                            | Size gate, quality probes, benchmark and storage tooling.                                                |
| `crates/wafflify/`                                    | [Wafflify](contributor/wafflify.md) shares the Rust transform between the native CLI and the Wasm build. |
| `packages/waffle/network/`                            | Rust virtual sockets and native socket adapter.                                                          |
| `packages/waffle-relay/`                              | Relay client and native server.                                                                          |
| `packages/waffle/browser/display/` and `browser/gpu/` | Display service, shared pixels and WebGPU bridge.                                                        |
| `tools/rust-sdk/` and `tools/wayland-sdk/`            | Guest toolchains and conformance tests.                                                                  |
| `tools/waffle-sim/`                                   | The [simulator](#simulate-crashes-from-a-seed), and in `origin/` the browser models unit tests share.    |
| `site/`                                               | The landing page. It has its own `package.json` and [README](../site/README.md).                         |
| `docs/`                                               | These docs. [The index](README.md) maps them by kind.                                                    |

## Change the docs

Run `bun run check:docs`, `bun run format:check` and `bun run test:ci` after a docs change. Public pages live in `docs/` and never link into `.internal/` or `plans/`. Several source files point at a doc path, so check with `grep -rn "docs/" --include='*.ts' .` before you move or rename a page.

## Changesets

A pull request that changes a file `@waffle-os/runtime` or `@waffle-os/relay` publishes must add a
changeset. Run `bunx changeset`, pick each changed package, choose `patch`, and describe the change
for its users. The Version Packages pull request turns those files into the changelogs.

If the change releases nothing a user could notice, run `bunx changeset --empty` instead. It adds a
changeset holding only `---` and `---`, which releases nothing and records that the pull request
chose not to.

CI enforces this in the Core job with `tools/ci-changeset-check.ts`. It packs both packages at the
pull request's merge base and head with `bun pm pack --dry-run`, the packer the release uses, so
each package's `files` field, `.npmignore` and Bun's always-included files decide what counts as
published. Tests, fixtures, `crates/`, `scripts/` and docs outside a package never count, and
neither does `tools/`, except the program tools the runtime's prepare step copies into its
published `tooling/program/` (`programToolSources` in
`packages/waffle/tooling/program-tools-package.ts`). A change to one of those counts as a change to
the runtime. A `package.json` edit that only changes `version` passes, so the Version Packages pull
request passes. Run the check locally with `bun tools/ci-changeset-check.ts origin/main HEAD`.

The check reads tracked files, not build output. The relay's `scripts/build.ts` produces its
published `dist/` but is not published itself, so a change to that build script alone is not
caught; add the changeset by hand.

## Pack the runtime

`bun run pack` writes the npm archive to `packages/waffle/.build/pack`. The release does the same
work and adds the commit it was built from.

The package's TypeScript differs from the repository's. `scripts/packed-source/` rewrites a copy of
it so an app's bundler can drop more:

- **Constants.** `Op.RETIRE` becomes its value when `Op` is a module-level table frozen where it is
  declared, `const Op = Object.freeze({ ... })`, and holds only plain names with constant values. It
  may spread another such table. Any other table stays as it is in Git. `as const` freezes nothing.
  A read that would run before its table exists now gives the value instead of throwing.
- **Unused tables.** An `Object.freeze` call that is the whole initializer of a module-level `const`
  is marked removable when running it can have no effect and cannot throw.

Compilers drop an import that nothing reads, so a constant is written in only when its import is safe
to skip. The packer reads only this repository's source to decide that. An import is safe to skip
when everything it loads comes from static imports of shipped files or of modules built into Node
and Bun, and none of it:

- is listed in `sideEffects`;
- awaits while it loads;
- has an `import()` anywhere;
- uses `node:module`.

Anything else stays as it is in Git, and so does a read in syntax the rewrite does not know. A module
that changes state while it loads must be listed in `sideEffects`. If it is not, any bundler may
drop it.

Packing prints what it left and why. To make a table eligible, freeze it.

The rewrite never adds or removes a line or changes a name, so a stack trace from the packaged
TypeScript shows the names and lines of the repository at that release's tag. Only columns move.

Packing fails when:

- the rewritten source does not type-check;
- `sideEffects` has a pattern, such as `./core/*.ts`, that could cover a shipped file. List each file;
- a shipped module names `require` or spells it as a string or template literal, because packing does
  not follow what it loads. A method of that name is fine. A name put together at run time is not
  found: the packer reads only this repository's reviewed source;
- a shipped module does more with the global `Object` than read or call `Object.name`, writes a
  member called `freeze`, or spells `Object` or `freeze` in a string. A frozen table is constant
  only while `Object.freeze` is the built-in one.

`prepare.ts` then builds the Node output from the rewritten files.

Unit tests run on the repository's source. To run any test command against the packed package,
outside the repository:

```sh
cd packages/waffle
bun scripts/test-installed.ts bun scripts/test-browser.ts --engine chromium --filter network-browser
```

Each check that installs the package packs its own copy. Set `RUNTIME_ARCHIVE` to use an archive you
already have, as CI does with the one its shared artifacts job packs.

## Release the runtime

Cut a patch release from a clean checkout with `bun run release:version` (`standards release prepare`). It audits the Changesets release plan, versions `@waffle-os/runtime` and `@waffle-os/relay` together, updates the changelogs and `bun.lock`, and verifies the resulting tree against `HEAD`. Commit the result on a branch and open a pull request targeting `main`.

Merge the pull request after **Complete CI gate** passes. When the merge parent already passed full CI on `main`, the release PR and merge commit qualify for the fast release smoke gate; otherwise CI falls back to normal path-filtered checks. Other pull requests can merge while the release PR runs CI, but if a new applicable changeset merges to `main` after preparing the release PR, regenerate the release PR with `bun run release:version` before merging so the consumed changesets match the actual merge parent.

[Main CI](../.github/workflows/ci-main.yml) checks both package versions before queuing
the shared CI workflow. Version changes, uncertain comparisons and explicit reruns
bypass the ordinary push queue. A replaced parent supplies no release evidence.
When the parent lacks proof, the release commit gets [normal CI](quality.md#which-checks-run)
and Release waits up to 90 minutes for its exact push run.

On a versioned push to `main`, `.github/workflows/release.yml` runs six least-privilege jobs:

1. `qualify` verifies the release plan and CI evidence (skipping CI polling when the merge parent already proved full CI, or waiting for exact-SHA push CI otherwise).
2. `pack` restores the verified `wafflify.wasm`, `wafflify-prepare.wasm` and `network.wasm` artifacts, builds and checks both archives once (the runtime's from [rewritten source](#pack-the-runtime)), runs `tarball-smoke.ts`, `pack-check.ts`, and `standards publint` on both tarballs, and uploads an immutable SHA-256-bound manifest artifact plus the retained runtime pack.
3. `publish` downloads the artifact by ID in an isolated job (`id-token: write`), validates every tarball without executing repository code, and submits missing versions to npm with provenance.
4. `tag` verifies npm registry metadata, archive digests, and SLSA v1 provenance before creating the Git tags and GitHub releases (keeping `@waffle-os/relay@<version>` as a draft until binaries attach).
5. `build-binaries` runs in parallel with `publish` and `tag`, building the static musl relay binaries and `wafflify` CLI and smoke-testing them against the retained runtime tarball.
6. `attach-binaries` downloads the verified binary assets by ID, uploads missing or incomplete assets via the GitHub REST API, verifies every asset digest, and publishes the `@waffle-os/relay@<version>` draft release.

To recover an interrupted release after `main` has moved on, use **Re-run failed jobs** on the original Release run for that release commit so `GITHUB_SHA` and the retained artifact IDs stay intact. If a `wafflify.wasm` cache entry was evicted, dispatch `ci.yml` on current `main` (or rerun the original Main CI producer run if Wafflify inputs changed since the release commit, because dispatching current `main` repopulates only its own cache key), then rerun the failed jobs on the original Release run. Manual `workflow_dispatch` on `release.yml` evaluates and repairs only the current `main` tip.

From a clean checkout, pack and verify candidate archives without publishing:

```sh
bun scripts/publish-runtime.ts --pack-dir "$OUTPUT"
bun scripts/publish-runtime.ts --verify-dir "$OUTPUT"
```

The output contains `runtime/runtime-<version>.tgz`, `relay/relay-<version>.tgz`, and
`runtime-release.json`. The receipt records the archive digests and the digest of each packed
`package.json`, including its `gitHead` stamp. The runtime archive includes prepared Node
modules, source and browser worker entries, network assets, and licenses.
