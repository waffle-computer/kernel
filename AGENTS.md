# Waffle

Waffle is the browser runtime for WebAssembly programs. The page owns one `createRuntime()`
instance and guests borrow its capabilities; never create a second runtime. `bun-wasm` and
`bash-web` consume Waffle as an exact commit-pinned Git dependency and list `waffle` in Bun's
`trustedDependencies`, so installation runs `prepare` and emits the Node entry points. Keep
source-only consumers and the generated Node exports working together.

## Where things live

- Read `docs/development.md` for the layout and `docs/concepts.md` before changing ownership,
  process or worker code.
- Read `docs/host-abi.md` before changing anything a guest can call.
- Read `docs/private-authority.md` before passing a runtime value into guest-reachable code.
- `plans/` holds owned follow-up work. `.internal/` holds working notes. Neither is user
  documentation, and public docs never link to them.

## Kernel scope

Waffle is a full kernel that a whole operating system can be built on (owner, 2026-11-16). It
provides processes, threads, pipes, the filesystem, the network, and the other operating-system
primitives programs need.

- Application protocols and tool integrations (LSP, editors, MCP and the like) live outside
  Waffle, as Waffle programs or packages in their own repositories, using only Waffle's public APIs.
- Issues for such programs may still be filed on Waffle, but must say the code goes in another
  repository (example: #283, LSP transport).
- Reviewers flag any change that crosses this line.
- For hard questions about how the kernel should behave (process and thread lifecycle, memory
  reuse, waits and wakes, signals, file descriptors), check how two or three established kernels
  handle it before designing: Linux, macOS/XNU or FreeBSD, OpenBSD, Fuchsia (Zircon), and gVisor,
  which like Waffle runs on top of a host that hides the hardware. Pick the best fit for the
  browser and record why in the design or PR. Not for everyday changes.

## Rules

- Work in an exclusive worktree. Never edit, build or test the shared checkout. Each run
  owns teardown of its processes and scratch. The owner's machine paths are in
  `.internal/owner-machine.md`.
- New code is TypeScript, with these explicitly authorized Rust exceptions:
  - the native relay server binary in `packages/waffle-relay/server/` (ADR 007), which never
    enters browser bundles, the npm package or a consumer's install;
  - the WebAssembly tool in `crates/wafflify` (ADR 009) for admission, interrupt instrumentation
    and the fork transform. Its native binary runs only in this repository's program build and CI and
    never enters browser bundles, the npm package or a consumer's install. Its wasm32-unknown-unknown
    form has two builds: a page loads the companion build lazily, the first time a prepared program
    forks, and only build tools and tests load the build that prepares programs. The runtime rewrites
    unprepared programs in TypeScript;
  - the kernel's core in `crates/kernel` (ADR 014): what works on the shared tables under the lock.
    It compiles to wasm32-unknown-unknown without `std`, allocation or dependencies. The page, the
    Workers and the disk stay TypeScript. `crates/kernel/pauses` is a host tool for its tests only.
    Nothing of it enters the npm package or a consumer's install while TypeScript is the default;
  - the build tool in `lab/programs/fork-modules` that splits the module with a program's `fork`
    copies into the usual ones and the rest. It uses `crates/wafflify`, runs only where programs are
    built, and never enters browser bundles, the npm package or a consumer's install;
  - the Linux host tool in `tools/rust-sdk/cargo-waffle/` (ADR 012) for Cargo dispatch and
    per-link Clang verification, excluded from runtime builds and package installation;
  - in every case, native OS code never enters browser bundles. Keep Bun APIs, JSON errors, public
    handles and engine policy in Bun. The Rust exceptions and source-install toolchain are recorded
    in ADR 007, ADR 009, ADR 012 and ADR 014. Do not check in compiled JavaScript, `dist/`, binaries,
    screenshots or test evidence: consumers clone this repository.
- Preserve pay-for-use loading: do not load the process implementation before the
  first spawn. Review the runtime artifact size deltas in the CI job summary
  and explain growth in the PR.
- Safari, especially on iOS, reserves a growable `SharedArrayBuffer`'s `maxByteLength` and a
  shared Wasm memory's maximum up front. Do not create growable backing ahead of the data it
  will hold, and count its full declared maximum against the iPhone reservation budget, never
  its `byteLength` or initial pages. See `docs/shared-memory.md`.
- All shared memory the runtime creates is charged to the page ledger
  (`packages/waffle/memory/reservations.ts`): fixed buffers in an installed realm come from
  `allocateSharedControl(bytes)`, and cross-Worker or growable backing from the page's
  `RuntimeReservations.buffer` attached to the Workers that map it. Never pack new state into an
  existing buffer's layout to avoid allocating.
- Every new or changed copied or adapted upstream implementation needs a classified
  overview row and section in `docs/bun-patches.md`, including upstream path and
  revision, local changes and reasons. Distinguish original adapters.
- Change matching consumers together. Write no old-shape fallbacks, version-skew paths or
  compatibility negotiation. Feature PRs do not bump versions; bump the patch once at release or consumer pin update.
- Do not open GitHub issues. Fix findings in scope, or record them in the owning plan.
- Source files and the landing site link to `docs/host-abi.md`, `docs/runtime-startup.md`,
  `docs/private-authority.md`, `docs/bun-patches.md`, `docs/getting-started.md` and
  `docs/architecture.md`. Keep those paths. Before moving any doc, run
  `grep -rn "docs/" --include='*.ts' --include='*.astro' .`.

## Maintainable code

- Read `docs/quality.md` and the bad/good examples in `docs/maintainable-code.md`
  before changing code. Run `bun run codequality` before and after the change;
  inspect the affected functions and explain material score changes.
- Use `bun run codequality --base origin/main` for branch feedback. Review functions
  in changed files first, including unmatched and removed entries; project averages
  and lower scores do not establish improved behavior or design.
- Keep behavior, ownership, error handling and hot-path costs intact. Guard clauses
  and early returns are valid. Extract helpers when they name a useful operation;
  do not scatter branches into tiny helpers or hide work to lower a score.
- Tests reach owned code through typed seams, such as a constructor option or an injected
  strategy whose production default is resolved once, never by setting, defining or deleting a
  property by its string name. The `string-keyed-reflection` lint rule enforces this.
- The scorecard reports complexity; existing Oxlint and `standards structure` rules remain hard
  gates. Do not weaken rules, exclude owned code, or add baseline allowances to make
  a report look better. Treat analyzer errors and missing or empty results as failed checks.

## Verify

Run from the exclusive worktree:

```sh
bun install --frozen-lockfile
bun install --cwd site --frozen-lockfile
bun run prepare:package
bun run quality
bun run test
bun run size
```

`bun run --cwd packages/waffle format` fixes Markdown formatting in `docs/`. `README.md` and `AGENTS.md` are not
formatter inputs.

The kernel's own tests are `bun tests/kernel/run.ts change browsers new`, run in `packages/waffle`.
They need Playwright's three browser engines and wasi-sdk 35 in `WASI_SDK_PATH`. Set
`STORAGE_SCRATCH_ROOT` to a verified data-drive scratch directory; the runner owns its browser and
profile cleanup. `packages/waffle/tests/kernel/README.md` lists the suites.
Do not duplicate another agent's substantial browser workload without coordinating.

On the owner's PC, run substantial builds and suites through the heavy runner described in
`.internal/owner-machine.md`.
