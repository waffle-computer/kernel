# Release program families

The Unix programs for Waffle are built, qualified, and published in families such as `coreutils`,
`git-wasi` and `python` from
[`waffle-computer/build-recipes`](https://github.com/waffle-computer/build-recipes).

This repository (`waffle-computer/kernel`) publishes:

- `@waffle-os/runtime` (including `@waffle-os/runtime/tooling` and the patched `wasi-libc` recipe)
- `@waffle-os/relay` and the native `waffle-relay` server binary
- the static Linux musl `wafflify` CLI release asset

## Release format (`waffle-program-release/7`)

Program releases publish a static, content-addressed `waffle-program-release/7` release tree under
`https://packages.waffleos.dev/v1/program-releases/<tag>/`:

- `catalog.json`: immutable manifest declaring `schema: "waffle-program-release/7"`, `tag`,
  `assetBase`, `runtime.waffleHostInterface`, `wafflify.revision`, the groups `baseFamilies` and
  `shellFamilies`, every family's programs
  (`id`, `path`, `aliases`, `wasm`, `copies`, `prepared` receipt, optional symbol sidecar), `artifacts[]`
  (matching `program.wasm`, the files in `copies` and auxiliary payloads such as
  `python-stdlib.tgz` to `filename`, `bytes`, and `sha256`), effective SPDX expression, notice files, and corresponding-source archive
  digests.
- `SHA256SUMS` and `SOURCE-SHA256SUMS`: digests for every published payload and corresponding-source
  tarball.
- Write-once immutable payload and corresponding-source files verified by signed origin readback and
  anonymous edge readback before publication completes.

The [`programs-v0.0.45` catalog](https://packages.waffleos.dev/v1/program-releases/programs-v0.0.45/catalog.json)
lists 29 families, 81 programs and 88 aliases. Its two groups overlap.

- `baseFamilies` contains `coreutils` and `ripgrep`. Both use only permissive licenses.
- `shellFamilies` contains 14 families including `coreutils`, `dash` for `/bin/sh` and `bash`.
  Ten of them have GPL terms.

When installing both groups, install `coreutils` once. You can also choose families outside
both groups, such as the CSV tool `xan`. [Programs and userland](programs.md#distribution-and-licenses)
names every family with GPL terms.

Each family lists its payload archives in `payloads[]` and its dependencies on other families'
payloads in `requires[]`. The smoke test finds Python's `stdlib` payload by name, checks its root
mount and matches its descriptor against the artifact before extracting the files.

A program of this release is packed: the kernel starts it without preparing it again. Its `copies` are
files with copies of its functions, which a forked process goes on in. The first has those that most
forks need. The list is empty for a program that never forks, and for one like `dash`, whose few copies
are inside its own file. An app tells the runtime where they are, in the receipt:

```ts
const prepared = {
  ...bash.prepared,
  copies: bash.copies.map((file: { wasm: string }) => new URL(file.wasm, catalog.assetBase).href),
}
```

The runtime loads each file when a fork first needs it, and takes only the one whose SHA-256 the program
has. Without the addresses `fork` works too, but the page makes the copies itself, which takes longer.

Consumers pin the release tag and exact `catalog.json` SHA-256, verify the catalog digest before
parsing JSON, check `runtime.waffleHostInterface` against their `@waffle-os/runtime` version, match
each `program.wasm`, each `wasm` in `program.copies` and each auxiliary payload to its
`family.artifacts[]` entry by `filename`, and verify exact `bytes` and `sha256` before installation.

## Host interface compatibility

Each program release records the exact `runtime.waffleHostInterface` integer and `wafflify.revision`
it was built and prepared for. The kernel enforces this pair in `packages/waffle/package.json` and
`scripts/runtime-release.test.ts`. The same pair doesn't prove
that they fit: a new import doesn't raise the interface, so a program can import a call that the runtime doesn't have.
Use a runtime and a program release that [were tested together](reference/compatibility.md#version-matrix), with every
call that the programs import. See [when the number goes up](host-abi.md#compatibility).
A change of the host interface or the Wafflify revision requires a new program release
cut and qualified in `waffle-computer/build-recipes` against the new runtime version.

## Released programs in kernel CI

Full family build, oracle, browser, and publication qualification runs in
`waffle-computer/build-recipes`. Kernel CI runs released programs on the local kernel in the
`programs` cases of the kernel's tests (`packages/waffle/tests/kernel/`), in Chromium, Firefox,
WebKit and Bun.

See [Program builds](contributor/program-builds.md) for the kernel-owned staging and preparation
contract exported by `@waffle-os/runtime/tooling`.
