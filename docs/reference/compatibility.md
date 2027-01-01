# Match a runtime, program set and sysroot

Check the host interface before choosing a program archive. The published
runtime and a source checkout can share a package version while accepting
different guest imports.

## Version matrix

The published column was checked on @@DATE@@. The source column
describes this checkout.

| Component                     | Published                                                                                                                                                                                            | Kernel source                                                                                               |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Runtime                       | [`@waffle-os/runtime@@@RUNTIME@@`](https://www.npmjs.com/package/@waffle-os/runtime/v/@@RUNTIME@@) from [its tag](https://github.com/waffle-computer/kernel/tree/%40waffle-os/runtime%40@@RUNTIME@@) | [Workspace package](../../packages/waffle/package.json) with unreleased changes                             |
| Runtime `waffleHostInterface` | @@INTERFACE@@                                                                                                                                                                                        | 11                                                                                                          |
| Program set                   | [`@@PROGRAMS@@`](https://packages.waffleos.dev/v1/program-releases/@@PROGRAMS@@/catalog.json), interface @@INTERFACE@@, built for runtime @@BUILT_FOR@@                                              | Built and released from [`waffle-computer/build-recipes`](https://github.com/waffle-computer/build-recipes) |
| Program packages on npm       | [`@waffle-os/base@0.0.25`](https://www.npmjs.com/package/@waffle-os/base/v/0.0.25), interface 4, 35 commands. Don't use them with runtime @@RUNTIME@@.                                               | None                                                                                                        |
| Waffle wasi-libc              | `waffle-v0.4.36`                                                                                                                                                                                     | [`waffle-v0.4.36`](../../packages/waffle/scripts/wasi-libc.json)                                            |
| Filesystem storage            | `memory` by default, `opfs` for persistence                                                                                                                                                          | `memory` by default, `opfs` for persistence                                                                 |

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
[quickstart](../getting-started.md) first uses a local WASI command without a
receipt, and then `grep` from the published release. For another prepared program, choose a runtime and program release
qualified together or rebuild with the matching sysroot and
[Wafflify revision](../contributor/wafflify.md).

The program release pipeline in
[`waffle-computer/build-recipes`](https://github.com/waffle-computer/build-recipes) distributes
versioned `waffle-program-release/6` catalogs and payloads under
`https://packages.waffleos.dev/v1/program-releases/<tag>/`. Pin the catalog SHA-256 and match
`runtime.waffleHostInterface` and `wafflify.revision` against your `@waffle-os/runtime` version.
See [program distribution](../adr/010-package-distribution.md) and
[program releases](../program-release.md).

### Programs with an old process call

A program can have the right interface, the right Wafflify revision and a valid receipt, and still
fail with `ENOEXEC`. That happens when it imports one of these calls of `runtime_proc`, even if it
never makes the call: `exec_access`, `inherited_fd`, `interrupted`, `job_of`, `kill_job`, `pipe`,
`poll` or `wait_job`. Runtime 0.0.213 still had them. The console names the first one that it finds:

```text
cannot compile app: CompileError: unsupported import runtime_proc.job_of
```

Waffle libc 0.4.34 and older can bring in `job_of` and `poll`. Build the program again with the
[pinned libc](../wasi-libc.md), and prepare it again. If your own code imports one of the calls, use a
call from the [import index](../host-abi.md#import-index) instead. In C, `posix_spawnp` and `waitpid`
run a child, `execvp` replaces the current program, and `pipe2` makes a pipe.

No program of `@@PROGRAMS@@` imports any of them.

## Update an app from 0.0.212

[Prepare again](../contributor/program-builds.md#build-programs-for-one-version-of-the-runtime) each program
that you ship prepared. Saved workspaces [have to be moved](#move-an-existing-workspace). In the app itself:

- These options are gone: `onProcessAdmission`, `observeOperations`, `hostIdentity`, `processHost`, and
  `fs`, `opfsIo`, `preview1`, `notification` and `processOwner` of `workers`. `createRuntime()` throws a
  `TypeError` if one of them is set.
- An app that gave `workers.fs` and `workers.opfsIo` removes both. The runtime then starts its own disk
  Worker. If the page has to make that one itself, pass it as [`workers.disk`](../guides/bundlers.md#without-vite).
- `memoryGroups`, `launcher` of `programs`, and `media` and `audioWorklet` of `workers` aren't built yet.
  `createRuntime()` throws `NotBuiltYet` if one of them is set.
- In Node and Bun leave out `workers`. `nodeWorkers()` is gone, and the runtime starts its own threads.
- `registerAdapter()` takes [the address of a module](../guides/program-adapters.md) instead of a
  function, and works only on a page.
- Leave out `argv0` of a package's program. Each program gets the `argv` that it is started with.
- `linkedSource()` [replaces `prepareLinkPlan`](../guides/link-libraries.md#coming-from-preparelinkplan).
- In place of `filesystem.flush()`, call `sync()`. Nothing replaces `filesystem.drain()`, which also waited for
  reads under way. First await the operations that have to finish, then call `sync()`.
- `connectRuntimeView()` and `createViewPort()` are gone. Another tab can show terminals
  through `joinWorkspace()` and [`lease.serve()`](../guides/runtime-views.md), which 0.0.212 has too. Its
  `output` now carries frames instead of bytes. Nothing replaces a view of a folder or a picture.
- The object `workspaces` has only `eraseCorrupt()` left. A runtime opens its workspace with
  `filesystem: { storage: "opfs", name }`.
- A rooted folder no longer has `stageTree()`, `publishTree()`, `unpublishTree()` and `statMany()`.
- `network().createHelper()` is gone. The option `networkEgress` of a command gives its programs a way out.
- Also gone: `processes()`, `registerHostAdapter()`, `retainConsumer()`, `operationDiagnostics()`, `identities`
  and `hostIdentity` of the runtime, `display().grant()`, packages with a `command` that runs on the page, and
  modules registered with `cooperative: true`.

[Release status](../status.md) lists the package entries that are gone and the calls that aren't built yet.

## Move an existing workspace

This version can't read a workspace that `@waffle-os/runtime` 0.0.169 to 0.0.212 saved with
`storage: "opfs"`. A start under the same `filesystem.name` fails with code
`UNSUPPORTED_FORMAT`, and so does `workspaces.eraseCorrupt(name)`. Both leave the old workspace as
it is, so you can go back to the old version and copy the files out. Older workspaces, and those in
IndexedDB, [are not found](#workspaces-that-are-not-found).

A workspace of this version with the same name goes first. Then the start opens that one,
`eraseCorrupt(name)` looks only at that one, and neither says anything about the old one.

A site has one origin, and only pages of that origin reach its workspaces. So the app with the old
version has to run at the same address, for example as a second page that you keep for this.

If 0.0.212 opens the workspace but shows none of its files, use 0.0.204. This happens on a site
where 0.0.204 or an older version ran after a newer one, for example because the app went back to it.
From 0.0.205 on, a new site has its workspaces in another folder, and 0.0.212 looks only there.
Both folders can have a workspace of the same name, each with other files. So if some files are
missing in 0.0.212, look with 0.0.204 too.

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

This version doesn't look for two older kinds of workspace. A start under the name of one makes an
empty workspace, and the old files stay where they are:

- One in IndexedDB, from any version.
- One that a version before 0.0.169 saved with `storage: "opfs"`, in a folder of the site's storage
  whose name begins with `bun-wasm-`. From 0.0.169 to 0.0.212 the folder's name begins with
  `waffle-disks`.

Copy the files out with the version that wrote them.
