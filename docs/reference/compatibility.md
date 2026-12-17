# Match a runtime, program set and sysroot

Check the host interface before choosing a program archive. The published
runtime and a source checkout can share a package version while accepting
different guest imports.

## Version matrix

This snapshot compares the published packages on 2026-12-14 with
[main at 0b055c5a3](https://github.com/waffle-computer/kernel/commit/0b055c5a3).

| Component                     | Published on npm                                                                                                                                                    | Kernel source                                                                  |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| Runtime                       | [`@waffle-os/runtime@0.0.179`](https://www.npmjs.com/package/@waffle-os/runtime/v/0.0.179) at [6e3bce3a](https://github.com/waffle-computer/kernel/commit/6e3bce3a) | Workspace version `0.0.179` with unreleased changes                            |
| Runtime `waffleHostInterface` | 6                                                                                                                                                                   | 8                                                                              |
| Program set                   | [`@waffle-os/base@0.0.25`](https://www.npmjs.com/package/@waffle-os/base/v/0.0.25), interface 4, 35 commands                                                        | Base sources require interface 8 and include threaded `dd`, 36 commands in all |
| Waffle wasi-libc              | `waffle-v0.4.10`                                                                                                                                                    | [`waffle-v0.4.28`](../../packages/waffle/scripts/wasi-libc.json)               |
| Filesystem storage            | `memory`, `opfs`, `indexeddb`, `auto`                                                                                                                               | `memory` by default, `opfs` for persistence                                    |

## Check a package set

[The manifest checker](../../packages/waffle/tooling/host-interface.ts)
requires a positive safe integer in `waffleHostInterface`. Every program
family's required value must equal the runtime's value. The `"*"` peer
dependency lets the installer share one runtime. It says nothing about
guest imports.

The two npm packages in the table differ on this check. The
[quickstart](../getting-started.md) exercises one working command.
It doesn't establish compatibility for the other commands. For interface
8, choose a runtime and programs qualified together or rebuild from the
matching sources. Rebuild C and [C++20](../cpp.md) guests with the
corresponding sysroot. Check [Wafflify receipts](../contributor/wafflify.md)
separately for prepared programs.

The program release pipeline in
[`waffle-computer/build-recipes`](https://github.com/waffle-computer/build-recipes) distributes
versioned `waffle-program-release/4` catalogs and payloads under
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
