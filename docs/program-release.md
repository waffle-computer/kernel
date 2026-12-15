# Release program families

Upstream WASI program families (`coreutils`, `findutils`, `grep`, `ripgrep`, `sed`, `awk`,
`diffutils`, `jq`, `tar`, `git-wasi`, and `python`) are built, qualified, and published from
[`waffle-computer/build-recipes`](https://github.com/waffle-computer/build-recipes).

This repository (`waffle-computer/kernel`) publishes:

- `@waffle-os/runtime` (including `@waffle-os/runtime/tooling` and the patched `wasi-libc` recipe)
- `@waffle-os/relay` and the native `waffle-relay` server binary
- the static Linux musl `wafflify` CLI release asset

## Release format (`waffle-program-release/4`)

Program releases publish a static, content-addressed `waffle-program-release/4` release tree under
`https://packages.waffleos.dev/v1/program-releases/<tag>/`:

- `catalog.json`: immutable manifest declaring `schema: "waffle-program-release/4"`, `tag`,
  `hostInterface`, `wafflifyRevision`, every family's programs (`wasm`, `sha256`, `bytes`,
  `prepared` receipt, optional symbol sidecar), auxiliary payloads (such as `python-stdlib.tgz`),
  effective SPDX expression, notice files, and corresponding-source archive digests.
- `SHA256SUMS` and `SOURCE-SHA256SUMS`: digests for every published payload and corresponding-source
  tarball.
- Write-once immutable payload and corresponding-source files verified by signed origin readback and
  anonymous edge readback before publication completes.

Consumers pin the release tag and exact `catalog.json` SHA-256, verify the catalog digest before
parsing JSON, check `hostInterface` against their `@waffle-os/runtime` version, and verify each
fetched `.wasm` or auxiliary payload's exact byte length and SHA-256 before installation.

## Host interface compatibility

Each program release records the exact `waffleHostInterface` integer and `wafflifyRevision` it was
built and prepared for. The kernel enforces this pair in `packages/waffle/package.json` and
`scripts/runtime-release.test.ts`. A runtime patch release that preserves the host interface needs no
program rebuild; a breaking host-interface or Wafflify revision bump requires a new program release
cut from `waffle-computer/build-recipes` against the new runtime version.

## Live smoke verification in kernel CI

Kernel CI runs `bun run smoke:programs` (`tools/program-release-smoke.ts`) in the
**Program SDK and live release smoke** job (`program-smoke`). It fetches the pinned
`waffle-program-release/4` catalog from `packages.waffleos.dev`, verifies the catalog and every
artifact's exact byte length and SHA-256, and executes real published `git`, `python` (with stdlib
and loopback TCP/UDP sockets), `rg`, `tar`, and `jq` binaries directly on the local
`packages/waffle` runtime.

See [Program builds](contributor/program-builds.md) for the kernel-owned staging and preparation
contract exported by `@waffle-os/runtime/tooling`.
