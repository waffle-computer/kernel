# Match a runtime, program set and sysroot

Check the host interface before choosing a program archive.

## Version matrix

These versions belong together. They were checked on 2027-01-01.

| Component                     | Version                                                                                                                                                                                  |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Runtime                       | [`@waffle-os/runtime@0.0.214`](https://www.npmjs.com/package/@waffle-os/runtime/v/0.0.214) from [its tag](https://github.com/waffle-computer/kernel/tree/%40waffle-os/runtime%400.0.214) |
| Runtime `waffleHostInterface` | 11                                                                                                                                                                                       |
| Program set                   | [`programs-v0.0.44`](https://packages.waffleos.dev/v1/program-releases/programs-v0.0.44/catalog.json), interface 11, built for runtime 0.0.213                                           |
| Waffle wasi-libc              | `waffle-v0.4.36`                                                                                                                                                                         |
| Filesystem storage            | `memory` by default, `opfs` for persistence                                                                                                                                              |

Don't install the program packages on npm with this runtime. Their newest bundle,
[`@waffle-os/base@0.0.25`](https://www.npmjs.com/package/@waffle-os/base/v/0.0.25), has host interface 4.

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

The runtime and the program set in the table passed this check together. The
[quickstart](../getting-started.md) first uses a local WASI command without a
receipt, and then `grep` from the program release. For another prepared program, choose a runtime and program release
qualified together or rebuild with the matching sysroot and
[Wafflify revision](../contributor/wafflify.md).

The program release pipeline in
[`waffle-computer/build-recipes`](https://github.com/waffle-computer/build-recipes) distributes
versioned `waffle-program-release/6` catalogs and payloads under
`https://packages.waffleos.dev/v1/program-releases/<tag>/`. Pin the catalog SHA-256 and match
`runtime.waffleHostInterface` and `wafflify.revision` against your `@waffle-os/runtime` version.
See [program distribution](../adr/010-package-distribution.md) and
[program releases](../program-release.md).

### Programs with a refused process call

A program can have the right interface, the right Wafflify revision and a valid receipt, and still
fail with `ENOEXEC`. That happens when it imports one of these calls of `runtime_proc`, even if it
never makes the call: `exec_access`, `inherited_fd`, `interrupted`, `job_of`, `kill_job`, `pipe`,
`poll` or `wait_job`. The console names the first one that it finds:

```text
cannot compile app: CompileError: unsupported import runtime_proc.job_of
```

An older Waffle libc can bring in `job_of` and `poll`. Build the program again with the
[pinned libc](../wasi-libc.md), and prepare it again. If your own code imports one of the calls, use a
call from the [import index](../host-abi.md#import-index) instead. In C, `posix_spawnp` and `waitpid`
run a child, `execvp` replaces the current program, and `pipe2` makes a pipe.

No program of `programs-v0.0.44` imports any of them.

### Programs with a refused mapping call

A C, C++ or Rust program that calls `mmap`, also through a crate such as `memmap2`, can fail with
`ENOEXEC`, even if it maps only private memory. That happens when it was linked with
`waffle-process.o` of Waffle's C library 0.4.20 to 0.4.37. It then imports one of these calls of
`runtime_fs`: `mmap_shared_attach` or `mmap_shared_detach`. The [Rust SDK](../sdk/rust.md) links that
file for you. A shell says `cannot execute binary file: Exec format error`, and a page gets
`start-failed`. The console names the first of the two that it finds:

```text
cannot compile app: CompileError: unsupported import runtime_fs.mmap_shared_attach
```

Build the program again with the [pinned libc](../wasi-libc.md), which uses
[`runtime_fs.mmap_shared`](../host-abi.md#shared-mappings).

A [prepared](../contributor/program-builds.md#prepare-a-program-for-distribution) program with one of
the two imports starts, and its private mappings work. Mapping a file as shared and writable fails
with `ENOSYS` until you build the program again.

No program of `programs-v0.0.44` imports either of them.

## Move an existing workspace

The runtime can't read a workspace in the older format, which an earlier version saved with
`storage: "opfs"`. A start under the same `filesystem.name` fails with code
`UNSUPPORTED_FORMAT`, and so does `workspaces.eraseCorrupt(name)`. Both leave the old workspace as
it is, so you can go back to the old version and copy the files out. Some workspaces [are not found](#workspaces-that-are-not-found).

A workspace in the current format with the same name goes first. Then the start opens that one,
`eraseCorrupt(name)` looks only at that one, and neither says anything about the old one.

A site has one origin, and only pages of that origin reach its workspaces. So the app with the old
version has to run at the same address, for example as a second page that you keep for this.

If the old version shows none of the files, or only some of them, look with an even older one
too. The [changelog](../../packages/waffle/CHANGELOG.md) says which.

1. In the app with the old version, back the folder up and let the person save the file. Stop the
   programs that write into it first. [`move-workspace.ts`](../../packages/waffle/examples/move-workspace.ts)
   has `backUp` and `restore`. Copy the file into both apps, and import the type `RootedFilesystem`
   from `@waffle-os/runtime`.

   ```ts
   const runtime = createRuntime({ filesystem: { storage: "opfs", name: "project" } })
   await runtime.filesystem.ready()
   const backup = await backUp(await runtime.filesystem.root("/work"))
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
   await runtime.filesystem.mkdirp("/work")
   await restore(await runtime.filesystem.root("/work"), file)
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
- **Files of more than 4,299,190,272 bytes,** a little over 4 GiB. This version can't store one, so
  `backUp` rejects and names it.
- **Metadata and ids** from `workspaces.create()`.
- **Programs.** Install them again, with builds for the new version. Back up your own folders and
  not `/`, which also has the runtime's files.

The example copies files in parts, so they don't have to fit into memory. `restore` rejects a backup
that is shorter or longer than its own list says, for example after an interrupted download, before
it makes anything.

The old workspace keeps using the site's storage. To delete it, use the old version, or clear the
site's data once everything you need is in a place outside the site.

This version can't import the archives of `workspaces.export()`, whose first bytes are `WAFDA001`.
Keep them. An archive may be your only copy. In the app with the version that made it, import it into a
new workspace and back the files up as above. `archive` is the archive as a `File`.

```ts
import { workspaces } from "@waffle-os/runtime/workspaces"

const { id } = await workspaces.import(archive.stream(), { name: "Restored" })
const session = await workspaces.open(id)
const backup = await backUp(session.filesystem).finally(() => session.close())
```

### Workspaces that are not found

The runtime doesn't look for two kinds of workspace. A start under the name of one makes an empty
workspace, and the old files stay where they are:

- One in IndexedDB.
- One in a folder of the site's storage whose name begins with `bun-wasm-`. The older format that the
  runtime does notice is in a folder whose name begins with `waffle-disks`.

Copy the files out with the version that wrote them.
