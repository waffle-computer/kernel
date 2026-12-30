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

This version can't read a workspace that `@waffle-os/runtime` 0.0.212 or an older version saved
with `storage: "opfs"`. A start under the same `filesystem.name` fails with code
`UNSUPPORTED_FORMAT`, and so does `workspaces.eraseCorrupt(name)`. Both leave the old workspace as
it is, so you can go back to the old version and copy the files out.

A site has one origin, and only pages of that origin reach its workspaces. So the app with the old
version has to run at the same address, for example as a second page that you keep for this.

1. In the app with the old version, back the folder up and let the person save the file. Stop the
   programs that write into it first. [`move-workspace.ts`](../../packages/waffle/examples/move-workspace.ts)
   has `backUp` and `restore`. Copy the file into both apps, and import the type `RootedFilesystem`
   from `@waffle-os/runtime`.

   ```ts
   const runtime = createRuntime({ filesystem: { storage: "opfs", name: "project" } })
   await runtime.filesystem.ready()
   const backup = await backUp(await runtime.filesystem.root("/work", { writable: false }))
   const link = document.createElement("a")
   link.href = URL.createObjectURL(backup)
   link.download = "project.backup"
   link.click()
   ```

2. In the app with the new version, choose another name and restore into the same folder, which has to be
   empty. In another one, links with an absolute path would lead nowhere. `file` is the `File` from
   an `<input type="file">`.

   ```ts
   const runtime = createRuntime({ filesystem: { storage: "opfs", name: "project-2" } })
   await runtime.filesystem.ready()
   await restore(await runtime.filesystem.root("/work", { writable: true }), file)
   ```

3. Load the page again and compare the files with the old ones before you delete anything. Keep the
   backup until then.

For a workspace that the old version made with `workspaces.create()`, open it there with
`workspaces.open(id)` and pass `session.filesystem` to `backUp`.

What comes along: names, contents, modes, access and modification times, empty folders, symbolic
links, and several names of one file. What doesn't:

- **Owners.** Everything belongs to root afterwards.
- **The time of the last change of an entry** (`ctime`) is the time of the restore.
- **Sockets, FIFOs and devices.** `backUp` rejects and names the first one. Remove it and try again.
- **Names that aren't UTF-8.** `backUp` rejects.
- **Metadata and ids** from `workspaces.create()`.
- **Programs.** Install them again, with builds for the new version. Back up your own folders and
  not `/`, which also has the runtime's files.

The example reads each file as a whole, so the largest one has to fit into memory.

The old workspace keeps using the site's storage. To delete it, use the old version, or clear the
site's data once everything you need is in a place outside the site.

An IndexedDB workspace of a much older version is not found at all, so a start under its name makes
an empty one. Copy its files out with the version that wrote it. No version imports the
`WAFDA001` archives of `workspaces.export()` any more.
