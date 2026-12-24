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

The published runtime and program release in the table pass this check.
`@waffle-os/base@0.0.25` doesn't. The [quickstart](../getting-started.md)
exercises one command from the release. It doesn't establish compatibility
for the other commands. No release has programs for the interface 11 of the
source yet: prepare them with its own Wafflify. For interface 10, choose a runtime
and programs qualified together or rebuild from the matching sources. Rebuild C and [C++20](../cpp.md) guests with the
corresponding sysroot. Check [Wafflify receipts](../contributor/wafflify.md)
separately for prepared programs.

The program release pipeline in
[`waffle-computer/build-recipes`](https://github.com/waffle-computer/build-recipes) distributes
versioned `waffle-program-release/5` catalogs and payloads under
`https://packages.waffleos.dev/v1/program-releases/<tag>/`. Pin the catalog SHA-256 and match
`runtime.waffleHostInterface` and `wafflify.revision` against your `@waffle-os/runtime` version.
See [program distribution](../adr/010-package-distribution.md) and
[program releases](../program-release.md).

## Move an existing workspace

1. Open the old workspace with the version that wrote it. Check which
   backend it used if the app requested `auto`. Save pending edits.
2. For an IndexedDB workspace, use the old app's export or read the files
   through its filesystem API. Save the copy outside the workspace. The
   OPFS catalog cannot discover or convert an IndexedDB database.
3. For a compatible diskfs workspace, close its active session and export
   a `WAFDA001` archive. The exporter takes an exclusive lease. Stream the
   result into your backup destination.
4. Import a compatible archive into a new workspace. For an ordinary file
   backup, create a workspace and restore files through its filesystem
   instead. Reopen the new workspace and compare paths and contents before
   removing the old data.

For example, a catalog export can write to a `WritableStream<Uint8Array>`
named `destination`. Run this on the version that can read the disk.

```ts
import { workspaces } from "@waffle-os/runtime/workspaces"

await workspaces.export(id).pipeTo(destination)
```

In the new app, import the saved archive from a browser `File`.

```ts
import { workspaces } from "@waffle-os/runtime/workspaces"

const restored = await workspaces.import(file.stream(), { name: "Restored project" })
console.log(restored.id)
```

[Archive import](../storage.md#archives) checks the final digest and totals
and syncs the new disk before publishing its catalog entry. Renaming a
database dump cannot turn it into a `WAFDA001` archive.
