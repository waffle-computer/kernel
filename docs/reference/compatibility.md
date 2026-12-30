# Match a runtime, program set and sysroot

Check the host interface before choosing a program archive. The published
runtime and a source checkout can share a package version while accepting
different guest imports.

## Version matrix

The published column was checked on 2026-12-23. The source column
describes this checkout.

| Component                     | Published                                                                                                                                                                                           | Kernel source                                                                                               |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Runtime                       | [`@waffle-os/runtime@0.0.212`](https://www.npmjs.com/package/@waffle-os/runtime/v/0.0.212) at [2003ca2f](https://github.com/waffle-computer/kernel/commit/2003ca2f38c56e6e0f3bc68a986ec91b77ebefa0) | [Workspace package](../../packages/waffle/package.json) with unreleased changes                             |
| Runtime `waffleHostInterface` | 10                                                                                                                                                                                                  | 11                                                                                                          |
| Program set                   | [`programs-v0.0.43`](https://packages.waffleos.dev/v1/program-releases/programs-v0.0.43/catalog.json), interface 10, built for runtime 0.0.209                                                      | Built and released from [`waffle-computer/build-recipes`](https://github.com/waffle-computer/build-recipes) |
| Program packages on npm       | [`@waffle-os/base@0.0.25`](https://www.npmjs.com/package/@waffle-os/base/v/0.0.25), interface 4, 35 commands. Don't use them with runtime 0.0.212.                                                  | None                                                                                                        |
| Waffle wasi-libc              | `waffle-v0.4.34`                                                                                                                                                                                    | [`waffle-v0.4.34`](../../packages/waffle/scripts/wasi-libc.json)                                            |
| Filesystem storage            | `memory` by default, `opfs` for persistence                                                                                                                                                         | `memory` by default, `opfs` for persistence                                                                 |

## Signal delivery and libc

Rebuild guests that install signal handlers with `waffle-v0.4.32` or later when
using this kernel. Older libc builds can deadlock if a handler calls `close` while the
interrupted thread holds the preopen lock. Older kernels can delay delivery
past a system call even with the new libc. The host interface number alone
does not tell you whether a pair has both fixes. See
[signal delivery on return](../host-abi.md#handlers-run-before-a-call-returns).

## Check a package set

[The manifest checker](../../packages/waffle/tooling/host-interface.ts)
requires a positive safe integer in `waffleHostInterface`. Every program
family's required value must equal the runtime's value. The `"*"` peer
dependency lets the installer share one runtime. It says nothing about
guest imports.

The published pair in the table passed this check together. The
[quickstart](../getting-started.md) uses a local WASI command without a
receipt. For a prepared program, choose a runtime and program release
qualified together or rebuild with the matching sysroot and
[Wafflify revision](../contributor/wafflify.md).

The program release pipeline in
[`waffle-computer/build-recipes`](https://github.com/waffle-computer/build-recipes) distributes
versioned `waffle-program-release/5` catalogs and payloads under
`https://packages.waffleos.dev/v1/program-releases/<tag>/`. Pin the catalog SHA-256 and match
`runtime.waffleHostInterface` and `wafflify.revision` against your `@waffle-os/runtime` version.
See [program distribution](../adr/010-package-distribution.md) and
[program releases](../program-release.md).

## Move an existing workspace

1. Open the workspace with the app and runtime that wrote it. Save pending edits.
2. Copy the files you need outside the site using that app or its filesystem API.
   Record the paths and any permissions and links you need to preserve.
3. Start the new runtime with a fresh [OPFS workspace name](../storage.md).
   Restore the files through the filesystem, then await `runtime.filesystem.sync()`.
4. Dispose the runtime, reopen the workspace and compare the paths and contents
   with your backup before deleting the original.

The new kernel does not discover older workspace catalogs, migrate IndexedDB
databases or import workspace archives.
