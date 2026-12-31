# ADR 009: Rust for WebAssembly tooling

## Status

Accepted on 2026-12-10. This record describes the plan for the rewrite.
See [where the passes run](../contributor/wafflify.md#where-the-passes-run)
for the two Wasm builds and [program admission](../architecture.md#which-programs-the-kernel-trusts)
for what the page does today.

## Context

Waffle reads and rewrites guest WebAssembly in three places:

- admission checks a binary before it runs;
- interrupt instrumentation adds the polls that let the kernel stop a busy guest;
- the planned Wafflify pass adds the cloneable continuations behind `fork()`.

Admission and interrupt instrumentation are TypeScript today.
`packages/waffle/interrupt/rewriter-internal.ts` carries its own Wasm decoder and encoder.
`packages/waffle/interrupt/admitted-store.ts` caches rewritten modules of 4 MiB or more in the page's
Cache Storage, so repeat launches skip the rewrite unless the browser answers too slowly.

Every program package this repository builds ([program release](../program-release.md)) pays that
rewrite on its first launch in each browser, although the program is known when the package is
built. `wasmparser` and `wasm-encoder` already decode, validate and encode the binary format,
including the exception handling and SIMD proposals the rewriter tracks by hand. Wafflify needs
them regardless.

## Decision

- **Language.** Code that reads or rewrites guest WebAssembly is Rust, built on `wasmparser` and
  `wasm-encoder`. This covers admission, interrupt instrumentation and the fork continuation
  transform, whether it runs when a package is built or in the page.
- **One crate.** All of it lives in `crates/wafflify`. The core is `no_std` with
  `forbid(unsafe_code)`, so one source serves both builds.
- **Native build.** A native binary processes program packages when they are built. Each package
  records the SHA-256 of the processed bytes together with the tool's transform revision and
  profile. At launch, a binary whose bytes, revision and profile match its record is compiled
  directly, with no rewrite. A record that doesn't match fails to load and names the rebuild.
  Processed bytes can't be processed a second time, so packages are rebuilt for each transform
  revision. A binary with no record takes the runtime path.
- **Wasm builds.** Two `wasm32-unknown-unknown` builds of the same core, from one crate and one
  build script. No generated `.wasm` is checked in.
  - `wafflify.wasm` only synthesizes rewind companions. The runtime loads it lazily, the first time a
    prepared program forks, so a page that never forks one never fetches it.
  - `wafflify-prepare.wasm` adds admission, the fork transform, instrumentation and the receipt.
    `loadWafflifyPreparation()` in the published tooling entry and this repository's tests load it. The
    runtime's module graph never names it, so no page downloads it.
  - The crate's `prepare` feature adds the second set of entry points. The companion entry point is
    always built, so no feature selection leaves a driver that does nothing.
  - The companion build links the operator rules of the admitted proposals only, and refuses an
    operator of any other proposal. Its message for such an operator can differ from the preparation
    build's, which keeps `wasmparser`'s wording. The core's `full-checks` feature picks between the two.
  - The companion build checks the program it reads, but not the companion it writes. The browser has
    to validate every module it compiles, so checking the companion first did the same work twice.
    That made the file larger and the first fork of a large program slower. Two things take the place
    of that check:
    - A page reports a companion the browser refuses as an error of its own, with the browser's
      message. The program's `fork` fails with `EIO`, and nothing of the companion is kept.
    - Browsers accept proposals that Wafflify does not admit, so a browser that compiles a companion
      does not show that it uses only admitted ones. The preparation build still checks what it writes
      against exactly those, as its last step. CI builds thousands of companions with the page's own
      `wafflify.wasm`. The native tool validates each one on its own, and the preparation build has to
      return the same bytes for the same program.
  - The preparation build uses the default release profile. The companion build uses one codegen unit,
    which makes it smaller and was no slower in Chromium, Firefox or WebKit. Settings that take
    another 18 KB or more off it, such as fat LTO or optimizing for size, made the first fork of git
    in Chromium 60 to 95 ms slower.
- **Memory.** Each Wasm build needs a
  `WebAssembly.Memory` large enough for an input binary and its output. That memory is not shared,
  has a fixed declared maximum, and the page ledger records it at that maximum
  ([shared memory](../shared-memory.md)). The benchmark gate measures it on WebKit.
- **Builds by place.**
  - Source preparation builds the Wasm form with the pinned Rust
    toolchain. CI builds it once, and prepared archives carry it with its checksum. A consumer
    verifies it before installing and never runs Cargo.
  - The native binary is built only in this repository's program build and CI. No consumer install
    builds or runs it.
  - Shared CI artifacts builds both Wasm drivers once on an exact cache miss. One input hash and one
    checksum file cover the pair. Each package preparation job verifies the same four files before
    installation. The path-filtered Rust job checks both targets and compares the prepare build with
    the native CLI built by its tests.
    Release restores and verifies the exact cache entry before packaging.
- **TypeScript stays at the edges.** The loader for the Wasm build, the prepared-hash check, the
  host imports and the process runner stay TypeScript.

## Consequences

- The TypeScript interrupt rewriter is deleted once the Rust build passes a benchmark gate. The gate
  measures rewrite throughput, first, repeat and reload launch latency, and download size, for dash,
  git and CPython. First launch and download size for unprepared binaries may come out worse, since
  the tool must be fetched and compiled. Those rows are reported, but they don't block. If the Rust
  build is slower on any other row, the deletion waits for an explicit decision. The deletion covers:
  - `rewriter-internal.ts` and `rewriter.ts`, `INTERRUPT_REWRITER_REVISION` and its pin test;
  - the TypeScript rewrite step in `loader-internal.ts`.
- The page caches stay. These are the in-page compiled-module cache and the Cache Storage store in
  `admitted-store.ts`. The store holds the Rust tool's output, keyed by input SHA-256, tool revision
  and profile, so repeat launches and reloads of an unprepared binary skip the tool.
- Until cutover, the runtime rewrites unprepared binaries in TypeScript. This repository's tests pass
  the prepare build to the module cache for comparison. Prepared programs skip both rewriters.
- At cutover the runtime has to load a build that prepares programs, which the download size row of
  the gate measures. A page that only runs prepared programs keeps loading just the companion build.
