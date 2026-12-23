# Release program families

Upstream WASI program families (`coreutils`, `findutils`, `grep`, `ripgrep`, `sed`, `awk`,
`diffutils`, `jq`, `tar`, `git-wasi`, and `python`) are built, qualified, and published from
[`waffle-computer/build-recipes`](https://github.com/waffle-computer/build-recipes).

This repository (`waffle-computer/kernel`) publishes:

- `@waffle-os/runtime` (including `@waffle-os/runtime/tooling` and the patched `wasi-libc` recipe)
- `@waffle-os/relay` and the native `waffle-relay` server binary
- the static Linux musl `wafflify` CLI release asset

## Release format (`waffle-program-release/5`)

Program releases publish a static, content-addressed `waffle-program-release/5` release tree under
`https://packages.waffleos.dev/v1/program-releases/<tag>/`:

- `catalog.json`: immutable manifest declaring `schema: "waffle-program-release/5"`, `tag`,
  `assetBase`, `runtime.waffleHostInterface`, `wafflify.revision`, every family's programs
  (`id`, `path`, `aliases`, `wasm`, `prepared` receipt, optional symbol sidecar), `artifacts[]`
  (matching `program.wasm` and auxiliary payloads such as `python-stdlib.tgz` to `filename`,
  `bytes`, and `sha256`), effective SPDX expression, notice files, and corresponding-source archive
  digests.
- `SHA256SUMS` and `SOURCE-SHA256SUMS`: digests for every published payload and corresponding-source
  tarball.
- Write-once immutable payload and corresponding-source files verified by signed origin readback and
  anonymous edge readback before publication completes.

Each family lists its payload archives in `payloads[]` and its dependencies on other families'
payloads in `requires[]`. The smoke test finds Python's `stdlib` payload by name, checks its root
mount and matches its descriptor against the artifact before extracting the files.

Consumers pin the release tag and exact `catalog.json` SHA-256, verify the catalog digest before
parsing JSON, check `runtime.waffleHostInterface` against their `@waffle-os/runtime` version, match
each `program.wasm` (and auxiliary payload) to its `family.artifacts[]` entry by `filename`, and
verify exact `bytes` and `sha256` before installation.

## Host interface compatibility

Each program release records the exact `runtime.waffleHostInterface` integer and `wafflify.revision`
it was built and prepared for. The kernel enforces this pair in `packages/waffle/package.json` and
`scripts/runtime-release.test.ts`. A runtime patch release that preserves the host interface needs no
program rebuild; a breaking host-interface or Wafflify revision bump requires a new program release
cut and qualified in `waffle-computer/build-recipes` against the new runtime version.

## Released programs in kernel CI

Full family build, oracle, browser, and publication qualification runs in
`waffle-computer/build-recipes`. Kernel CI runs released programs on the local kernel in the
`programs` cases of the kernel's tests (`packages/waffle/tests/kernel/`), in Chromium, Firefox,
WebKit and Bun.

`tools/program-release-smoke.ts` (`bun run smoke:programs`) starts five released programs through
`createRuntime()` in Bun. That needs a runtime outside a browser, which the new kernel doesn't have
yet, so CI doesn't run it.

See [Program builds](contributor/program-builds.md) for the kernel-owned staging and preparation
contract exported by `@waffle-os/runtime/tooling`.
