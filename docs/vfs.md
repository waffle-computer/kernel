# Filesystem storage

The page and guest workers send requests to one VFS kernel worker. It owns
the mount table, descriptors and filesystem drivers. For OPFS, the page manages an
[I/O Worker pool](adr/011-opfs-workspaces.md) and shares the available
synchronous access handles across volumes.

## Choose a root

`createRuntime({ filesystem })` takes these options:

| Option          | Values                                            | Default              |
| --------------- | ------------------------------------------------- | -------------------- |
| `storage`       | `"memory"` or `"opfs"`                            | `"memory"`           |
| `name`          | Workspace name for a persistent root              | `"waffle-workspace"` |
| `onBusy`        | `"error"` or `"wait"`                             | `"error"`            |
| `machineId`     | 32 lowercase hex characters for `/etc/machine-id` | See below            |
| `onStateChange` | Called with `{ status, error?, lockGrantedAt? }`  | None                 |

`"memory"` mounts a tmpfs root that disappears with the runtime. `"opfs"` mounts a persistent
diskfs root, which stores file data in extents in an OPFS directory of its own (see
[Where the files are](storage.md#where-the-files-are)). If OPFS
or Web Locks are unavailable or denied, startup fails with `StorageUnavailableError`
(`STORAGE_UNAVAILABLE`) instead of falling back. Contradictory settings (such as `storage: "memory"`
with a `diskfs` mount at `/`, or `storage: "opfs"` with a `tmpfs` there) fail with `VfsError` code
`INVALID_VFS_SETTINGS`.

A name can have 200 characters, and more than one counts for each that a file name can't have. Waffle
rejects a longer one with `ENAMETOOLONG` before it opens the storage.

Time zone data needs no mount. When the filesystem has no `/usr/share/zoneinfo`, that
path serves read-only zone files, and `/etc/localtime` links to the runtime's zone unless
the file exists. Neither writes to the root volume or appears in a directory listing. A
real `/usr/share/zoneinfo` replaces the served one as a whole, and `/usr` can be a
directory, a symlink or missing. A watch keeps the directory it was opened on, so one on the
served files reports nothing, even after a real directory replaces them: open a new watch then.

See the [process and device file reference](reference/procfs-devfs.md) for
`/proc/self`, task statistics, byte devices and terminal paths.

## The order of calls

What a page starts or opens finds what its earlier file calls did, also when nobody has awaited those:

```ts
runtime.filesystem.writeFile("/work/hello.sh", "echo hello\n")
await runtime.run("/usr/bin/dash", ["/work/hello.sh"])
```

This is so for the calls of `runtime.filesystem` itself, such as `writeFile`, `mkdirp`, `move` and `remove`. Commands, `boot()`,
`filesystem.root()`, `directoryHandle()`, installations and lookups wait until these calls are done with the
files. They don't wait for the disk to save anything, and not for bytes that the app still has to bring for a `readFile`. `watch()` and mounts don't wait: await the calls that make their folder first. If
a call fails, only its own promise says so. Await a call when the next one depends on its success, or when both are file calls:
`writeFile` calls run one after another, but a `move` right after a `writeFile` can come first.

## Mounts

Without the option `mounts`, a runtime starts with these file systems beside its root:

| Path       | Type     | What it has                                   |
| ---------- | -------- | --------------------------------------------- |
| `/run`     | `tmpfs`  | Mode `0755`. It belongs to the programs' user |
| `/proc`    | `procfs` | Processes and the system                      |
| `/dev`     | `devfs`  | Devices                                       |
| `/dev/shm` | `tmpfs`  | Mode `01777`                                  |

A `tmpfs` is only in memory, also when the root is saved. `filesystem.move()` from there to a saved
directory fails with `EXDEV`, as between any two mounts. If a saved file has the name of one of these
directories, the runtime starts without that mount, and `onError` hears of it.

`/tmp` is a directory of the root with mode `01777`, so its files can leave memory, and a file can be renamed from there into
any other directory of the root. It is empty at each start, also when the root is saved and when another tab takes the
workspace over. A file that also has a name elsewhere keeps that one. A page can mount a `tmpfs` at `/tmp`. Its files stay in
memory, and the limits below count for it.

The start doesn't wait until the old files are deleted. Their space becomes free little by little once the runtime has saved
something, or when a program needs it, and the next start goes on with the rest. Until then `statfs` counts them as used. A
runtime that only reads leaves them on the disk.

A link into `/tmp` leads nowhere after the next start. If `/work`, the user's home directory or one with programs is such a
link, the start makes an empty directory where it points. Such a start writes to the workspace, as does one that makes a mount
point below `/tmp`, so a page that was parked with the same workspace then ends as
[`"superseded"`](storage.md#park-a-hidden-page).

With `mounts`, a runtime has exactly what the list says, and the start fails when one of them can't be mounted. The first
entry is `/`. Its type is `"tmpfs"` with `storage: "memory"`, and `"diskfs"` with `storage: "opfs"`.

```ts
const runtime = createRuntime({
  filesystem: { storage: "opfs", name: "notes" },
  mounts: [
    { at: "/", type: "diskfs" },
    { at: "/proc", type: "procfs" },
    { at: "/dev", type: "devfs" },
    { at: "/tmp", type: "tmpfs", rootMode: 0o1777, createMountPoint: true },
  ],
  filesystemBudget: { tmpfsBytes: 64 * 1024 * 1024 },
})
```

`runtime.mounts` changes them later:

```ts
const { mounts } = runtime
const cache = await mounts.mount({
  at: "/work/cache",
  type: "tmpfs",
  maxBytes: 16 * 1024 * 1024,
  createMountPoint: true,
})
console.log(mounts.list().map(({ id, type }) => `${id} ${type}`))
await mounts.unmount(cache.id)
```

- **The place** is a directory that exists. With `createMountPoint: true` missing directories are made, and they stay when
  the mount fails. What the directory has is hidden until the mount is gone. Links are followed, but one that a program can
  have made fails with `EACCES`. A second mount at the same place fails with `EBUSY`.
- **`unmount(id)`** deletes all files of a `tmpfs`. It fails with `EBUSY` while a file or folder in it is open, while it is a
  program's current directory, and while another mount is in it. The root can't be unmounted.
- **`list()`** answers at once, with an empty list until the runtime has started. It names each mount by the path that it has
  now. After the runtime has lost its workspace, it throws.
- **Limits.** `filesystemBudget.tmpfsBytes` is what all `tmpfs` mounts may have together, and `maxBytes` what one of them may
  have. Both count in pages of 4 KiB. A write past them fails with `ENOSPC`. Without a budget it is 512 MiB. Without a saved
  root, the files of the root count too, see [Without storage](storage.md#without-storage). A file of more than 28 KiB also
  takes pages that say where its contents are, about one for each 4 MiB. The time zones in `/usr/share/zoneinfo` don't count.
- **How many files.** A page can keep 8,192 files, directories and links in memory at once, with 16,384 rows for names.
  Saved directories can leave memory to make room. An open file keeps the names in its directory and every parent directory
  in memory together. If they don't fit, opening a saved file can fail with `ENOMEM` and creating one can fail with `ENOSPC`.
- **Memory mounts.** With a saved root, all memory mounts together can use 4,096 files, directories and links and 8,192 rows for
  names. The devices in `/dev` are about 50 of both. A name of more than 28 bytes counts as two to six. What a symbolic link
  says counts too, as one name for each 56 bytes begun. Past either limit a program gets `ENOSPC`, and the saved files keep
  their room. Deleting files makes room again. `statfs` tells how many still fit.
- **Other types.** `procfs` can only be at `/proc` and `devfs` only at `/dev`. A second `diskfs` and
  `zoneinfofs` fail with `ENOTSUP`. `host` is a [directory of the computer](guides/node-host.md#use-a-linux-directory) in Node
  and Bun on Linux, and fails with `ENOTSUP` on a page.

`mounts.bind()`, `noexec` of a `tmpfs`, `maxBytes` of the root, and `unmount()` with `detach: true` while the mount is in use aren't built
yet.

## Rooted filesystems

To share one directory with a Worker or iframe, [send a runtime view](guides/runtime-views.md).

`runtime.filesystem.root(path, options)` returns a `RootedFilesystem` confined to one directory
of one mount. `..` stops at the root, and a path that would cross into another mount fails with
`EXDEV`. Symlinks are followed inside the root by default. Two options tighten that:

| Option             | Effect                                                                                                               |
| ------------------ | -------------------------------------------------------------------------------------------------------------------- |
| `absoluteSymlinks` | `"reject"` refuses a link whose target is absolute with `EACCES`. The default `"in-root"` resolves it from the root. |
| `symlinks`         | `"reject"` refuses to traverse any link, anywhere in a path, with `ELOOP`, like Linux `RESOLVE_NO_SYMLINKS`.         |

Under `symlinks: "reject"`, calls that act on a final link itself still work: `stat` with
`follow: false`, `readlink`, `rename` and `unlink`.

A folder keeps its name and its directory together. Once the directory has another name, or its name leads somewhere else,
every call fails with `ESTALE`, also after a move back. With `binding: "inode"` the folder is the directory itself, wherever
it is moved. Calls after `close()` fail with `EBADF`. Files that were opened below the folder stay open.

`unlink(path, { recursive: true })` removes a file, a link or a whole directory tree, like
`rm -rf`, but it never follows a link. A link inside the tree is removed and its target is left
alone, and a link earlier in `path` fails with `ELOOP`. It returns `false` when nothing is there,
including when a parent is missing, and fails with `EBUSY`, before removing anything, when a mount
sits anywhere inside the tree. A large tree goes in several steps, so another error can leave a part of it. So can a volume
that is mounted in the tree meanwhile: the call fails with `EBUSY` then too, and nothing in the volume is removed.

### Programs that change the tree meanwhile

Each call follows its path and makes its change while it holds the kernel's lock, as if both were one step. A program that
swaps a directory for a link at any moment can make the call fail or find nothing, and never leads it out of the folder.

Inside the folder the page is root, like a system's installer. Behind a link it stays root only if no program can have made
that link: the link belongs to root, and so do the directories on the way to it, which nobody else can change. That is so
for `/bin -> usr/bin` in most systems. Behind any other link the page can do what a program can, and fails with `EACCES` or
`EPERM` where that is not enough. The same holds for a second name (a hard link) that a program can have given a file of
the system. `rename`, `unlink` and `replaceFile` change only the name in that case, never the file.

### Open files and locks

`open` answers with an `OpenFile`. Its duplicates share one position, like the descriptors of `dup`, and calls that use the
position run in the order in which they were made. The file stays open when its name goes to another file or away.

`lock` takes the locks that programs take with `flock` and `fcntl`, so both wait for each other:

| `style`   | Belongs to                                                                                 |
| --------- | ------------------------------------------------------------------------------------------ |
| `"flock"` | The open file and its duplicates. It is for the whole file.                                |
| `"ofd"`   | The open file and its duplicates. It is for a range.                                       |
| `"posix"` | The page, as one process. It ends when the page closes any of its open files on that file. |

Without `wait`, a lock that is taken fails with `EAGAIN`. With it, the call waits until the lock is free. It ends with
`EINTR` when its `signal` is aborted or the runtime is disposed, with `EBADF` when its file is closed, and with `EDEADLK`
when the owner of a `posix` range waits for one of the page's.

`openRevision` reads a file as it was when the reader was opened. The kernel does not keep old bytes, so `read` fails with
`ESTALE` once the contents have changed.

## Whole files from the page

`runtime.filesystem` reads and writes whole files by their absolute paths:

- `readFile` and `readText` answer `undefined` only when nothing has that name. For a directory they fail with
  `EISDIR`. Earlier versions answered `undefined` there too.
- `writeFile` makes the directories on the way. `remove` takes a directory away with everything in it.
- With `ifContent`, `writeFile` and `remove` act only on a file that has exactly these bytes. Otherwise `writeFile` fails
  with `EAGAIN`, and `remove` answers `false`. A file that the page may not read, or not write, is `EACCES`, and a path below
  a file is `ENOTDIR`.
- `writeFileDurable` is done when the disk has the file. In memory, where nothing lasts, it fails before anything changes.
- Every name has one spelling. A path with another one, such as an escape for a letter that UTF-8 can say, is `EINVAL`,
  and nothing is made.
- The page can change what belongs to the system, such as `/usr/bin`, but only at the place that the path names word for
  word. Where a link is on the way or at the end, it can do what a program can, and otherwise fails with `EACCES` or
  `EPERM`. The same goes for a second name (a hard link) that a program can have given a file of the system. So no program
  can lead the page there with a link.

### When `writeFile` is more than one change

New contents of up to 256 KiB that are at least as long as the old ones replace them in one change. Everything else takes
several changes, one after another:

- a new file, which is there without contents first,
- contents of more than 256 KiB,
- contents that are shorter than the old ones.

Between two of them:

- Somebody who reads the file can see a mix of old and new contents, or a part.
- What a program writes to the file can end up mixed with what the page writes. `ifContent` doesn't prevent that. It is
  compared together with the first change, and the others follow without a look. `writeFile` still succeeds.
- The disk can save the file as it is at that moment. When the tab closes or crashes then, the file stays like that.
  So it does when `dispose()` ends a write that hangs for more than five seconds, and that call then fails.
  `writeFileDurable` doesn't prevent it either: it only says when everything is saved.

To replace a file at once, use [`replaceFile`](#replacing-a-file) of a rooted folder. Or write the contents to a new name in
the same directory and `move` that over the old name.
Everybody then sees the old file or the new one. The new file has its own mode and owner, and other names of the old file
keep the old contents.

## Replacing a file

`rename` over an existing file replaces it atomically on every root, as POSIX `rename(2)` does. A
concurrent `stat`, `open`, `readFile` or `readlink` of the destination sees the old file or the new
one, never `ENOENT`. `replaceSymlink` and file stage commits replace their destination the same
way. A file descriptor open on the replaced file keeps reading it until it closes, and its storage
is freed after that.

`replaceFile(path, content, options)` and `replaceSymlink(path, target, options)` do that for the page. `content` is a
`Uint8Array`, with the `mode` of the new file in the options, or a stage from `stageFile({ mode })` that was written piece by
piece. The bytes, the paths and the options are copied before the call returns. The new file belongs to whoever would own it
if it were made there, and gets its name only when it is whole. Until then it waits in `/.waffle-replace` at the root of its
volume, where only root can look. What a crash leaves there goes the next time the page replaces something.

A replacement can have conditions, which are checked in the same step:

| Option         | Fails with | When                                                           |
| -------------- | ---------- | -------------------------------------------------------------- |
| `ifVersion`    | `ESTALE`   | The name has another file, or the file was changed.            |
| `exclusive`    | `EEXIST`   | The name is taken.                                             |
| `ifSize`       | `EAGAIN`   | The file has another size, or there is none.                   |
| `ifSingleLink` | `EAGAIN`   | The file has a second name, which would keep the old contents. |

With `durability: "durable"` the call is done when the disk has the change. Files in memory fail with `ENOTSUP`.
While the disk saves a staged file, another operation can publish first. If the order matters, await one replacement
before starting the next.

`operation` names a request. If the page closes before you get an answer, repeat the request with the same `operation`.
Each volume remembers the last 256 replacements that gave a file or symlink its new name, in the order of those moves.
A refused request takes no slot. A repeat returns the recorded version without changing the file or renewing the slot.
You can ask for durability on a repeat. Changing the destination, contents or conditions for a remembered
`operation` fails with `EINVAL`.

A replacement counts once the move succeeds, even if the final save fails. After a crash, the volume remembers the
moves that reached disk. Once an operation expires, repeating it runs the request again and can overwrite newer contents.
Use `ifVersion` to reject a changed file with `ESTALE`, or `exclusive` to reject a name that is taken with `EEXIST`.

`reconcile(operation)` only asks. It answers `committed` with a receipt, `not-committed`, or `unknown` when the volume may have
forgotten the operation. Files in memory remember their operations only until the runtime ends, and `reconcile` answers
`unknown` for them.

`replaceContent`, `stage.seal()` and `rename` with `exchange` are not built yet.

## Files awaiting content

When you know a file's size, permissions and SHA-256, you can put it in a directory
before you have its bytes. Both memory and disk roots support this. The example uses
a lowercase hexadecimal SHA-256 and a size in bytes.

```ts
const root = await runtime.filesystem.root("/")
const serving = runtime.filesystem.servePending(async (file, signal) => {
  const stage = await root.stageFile()
  try {
    const bytes = await download(file.sha256, signal)
    await stage.write(bytes)
    await stage.finish()
    await root.fillPending(file, stage, { durability: "visible" })
  } catch (error) {
    await stage.abort()
    throw error
  }
})
await root.createPending("tool", { mode: 0o755, size: BigInt(size), sha256 })
```

Register one handler per filesystem. A second one fails with `EBUSY`. Route each request to the
root that holds the file. Call `serving.dispose()` when you stop serving files, then close the
root. A program that still waits then gets `EIO`. To fill a file before a guest requests it, pass
the result of `await root.stat("tool")` as the first argument of `fillPending`. Use
`durability: "durable"` to wait until the disk has the contents. For files in memory that fails
with `ENOTSUP`.

Creation fails if the name already exists. The file appears immediately in directory
listings. Its links, mode and times work as usual. Host stat reports `pending: true`
until the bytes arrive. Host reads fail immediately with `CONTENT_PENDING`, so the
handler can inspect the filesystem without waiting for itself. A file with the same bytes as
an installed program isn't pending: Waffle gets its contents without the handler.

The file of an installed program is there before its bytes too. A read of the page loads the program, like a
start or a guest's open. Its size comes from the package's receipt (`prepared`). Without a receipt nobody knows
the size yet: programs see 1, and host stat reports `pending: true` until the program is loaded, although the
page can read it.

A guest can check permissions or open a path-only descriptor without fetching the
file. An ordinary open, an executable launch or truncation to a nonzero size waits
for content. Concurrent callers share one request across hard links and symlinks.
A handled `SIGINT`, `SIGTERM`, `SIGHUP` or `SIGQUIT` can end the wait with `EINTR`, as
[Signals during a download](host-abi.md#signals-during-a-download) says.
The handler gets an abort signal when the last waiter leaves. Append keeps the
downloaded bytes. Opening with `O_TRUNC` or truncating to zero discards the pending
content immediately.

Filling verifies the size, digest and file identity. It preserves the inode, timestamps
and versions, even after a rename. A late fill cannot overwrite a replacement. It fails with
`ESTALE`, as it does when the file has no name below the root any more. Wrong contents fail with
`EIO`. After either, the stage can still be used or aborted. A failed
download leaves the file pending for the next open. Without a handler, or if the
handler returns without filling the file, the guest gets `EIO`. A handler can throw
`VfsErrnoError` to report a specific failure such as `ENOSPC`. `ENOENT` reaches the guest as
`EIO`, because the file is there.

For a directory whose entries you don't yet know, use
`runtime.filesystem.registerLazyPaths({ prefixes: ["/lib"] }, materialize)`. A guest
lookup of a missing name under that prefix waits for `materialize(path, signal)`. Host calls never
start it. The next command waits until the registration has begun. If that fails, `reportError` gets
the error and commands run all the same. Waffle tries a directory that it couldn't read again within
a quarter of a second, and code that it couldn't load at the next registration.

`materialize` is asked for one name at a time, as a directory listing would have it, and not for the
whole path that the guest wants:

- For `/lib/deep/file` it is asked for `/lib/deep` first, and for `/lib/deep/file` when that is a
  directory. A loader that puts a whole package there at the first question isn't asked again.
- When the prefix itself is missing, it is asked for the prefix first, even if directories above it
  are missing too.
- A guest that comes through a link asks for the place that the link leads to. The path is
  spelled with the prefix, wherever that leads at the time. With `/current` leading to `/v2`, a
  registration of `/current/lib` is asked for `/current/lib/file` also when the guest opens
  `/v2/lib/file`.

When several registrations have the place, they are asked in the order in which they were made, until
the name is there. If one has nothing for a name, let it return, or throw a `VfsErrnoError` with
`ENOENT`. When nobody has it, the guest gets `ENOENT`. Any other error ends the lookup and is what
the guest gets. Concurrent lookups of a name share one call, and `signal` is aborted when the last of
them leaves. Nobody is asked for a name that is there by then.

A directory that somebody else makes below a prefix becomes lazy within a quarter of a second. So
does the new place when a link in a prefix is changed. Directories that `materialize` makes are
lazy when its call is over.

Until then a guest that looks into such a directory gets `ENOENT` for what isn't there yet. So a
loader that takes long should unpack elsewhere, and move the finished directory into place with the
`rename` of a folder. Nobody sees a part of it then. Elsewhere means outside the prefixes, but in the
same file system: `/tmp` is another one, and a move from there fails with `EXDEV`.

When all its entries exist, call `registration.markMaterialized({ prefixes: ["/lib"] })`
on the returned registration. Whoever waits below that prefix looks again at once. `dispose()` ends
the whole registration. Use pending files for names you already know.

## Watches

`runtime.filesystem.watch()` returns a handle immediately. The kernel registers
the subscription asynchronously. Start watching before you read the initial
tree and reconcile changes with a fresh listing after overflow.

```ts
const watch = runtime.filesystem.watch("/workspace", {
  onBatch(batch) {
    if (batch.kind === "overflow") console.warn("Refresh the directory")
    if (batch.kind === "events") console.log(batch.events)
  },
  onError: console.error,
})
try {
  await showWorkspace()
} finally {
  watch.close()
  await watch.closed
}
```

Watches are recursive by default. Use `recursive: false` for direct children.
`onBatch` receives each batch. A batch's `kind` is `"events"`, `"overflow"` or `"closed"`. An
`"events"` batch lists events with a `type`, a `name` and a per-watch sequence `id`. `"overflow"`
means the kernel dropped events, so refresh your view of the tree. `"closed"` arrives when the
kernel ends the watch, and the handle then closes. `onEvent`, if set, receives the
same batches. `onError` reports a watch that could not be registered, and `onClose` runs once when
the handle closes for any reason.

Changes are told soon after they are made, in their order. A page that is busy hears of all of them
when it comes to it: up to 16,384 are kept, and then `"overflow"` says that some are missing.
`runtime.filesystem.sync()` and `root.sync()` first tell of every change that was made before the
call, also when they fail. `watch.close()` and the end of the runtime drop what was not told
yet. Call `sync()` before that if you need it. Filling a pending file is no change.

On a [Linux host directory mount](guides/node-host.md#use-a-linux-directory), watches report
changes committed through this Waffle runtime. If an editor or another process writes directly
to the host directory, refresh your view explicitly. Reread the file or list the directory
again, even if the watch is still open and has reported no overflow.

Guest watch imports are described in [Host ABI](host-abi.md#guest-filesystem-watches).

## Directory pages

Start `fd_readdir` with cookie 0. Cookies 1 and 2 follow `.` and `..`.
Later cookies identify the last name returned in that descriptor scope.
The next page starts after that name, so inserting or removing an earlier
entry does not shift the scan. A scan does not freeze the directory.

A directory reader requests enough entries to fill the caller's
buffer, at most 256 per kernel request. It caches whole listings separately
for lookup. Closing the descriptor scope discards its cursor. An unknown
cookie beyond the two dot entries fails with `EINVAL`.

## File link counts

`FileStat.nlink` counts directory names that refer to a node. Opening a descriptor
does not add a link. A regular file with two names reports 2. After both names are
removed, an open descriptor reports 0 and can still read the file until close.
WASI path stat and descriptor stat expose this count.

Moving a name leaves its node's count unchanged. Replacing a name removes one
link from the displaced node. Diskfs stores the count in each inode record, so it
survives a reload.

Directories follow the Unix convention: a new directory has 2 links, its own name and
its `.` entry, and each child directory adds one for its `..` entry. The root starts
at 2.

## Shared-memory files

Use [shared-memory files](guides/shared-memory-files.md) for named objects
under `/dev/shm`, anonymous memfds and bounded writable `MAP_SHARED` mappings.
The guide covers seals, growth and reading damaged rectangles from the host.

## Workspace leases

Only one runtime at a time may own a persistent workspace. The kernel worker takes an exclusive
Web Lock on the workspace before mounting it. With `onBusy: "error"`, a held lock fails startup
with `VfsError` code `WORKSPACE_BUSY`. With `onBusy: "wait"`, startup waits until the owner
releases it. After a clear of the site's data a browser can leave the Worker of a closed or reloaded page holding
the lock for good. The next startup then takes the lock over after about two seconds. It does so only when that page
is gone and the Worker's file is too, so a Worker that may still be saving keeps its workspace. With `onBusy: "error"`,
startup waits up to two seconds more in this case. If the browser is slow to answer, it can still fail with
`WORKSPACE_BUSY`, and works when it is tried again.

A mount checks the two-slot OPFS workspace catalog before it asks for the lock, and checks it again once it holds the lock. A workspace ID the
catalog never issued, or one whose removal has already been recorded, fails with `ENOENT` straight
away under either `onBusy` setting. A named root outside the catalog is still formatted on first
open. A removal that lands while the mount waits for the lock is caught by the second check, so
the mount never opens a removed workspace.

A close ends the volume's disk after its final commit and fails any I/O still pending. It does not
close the OPFS handles one by one: the page stops the volume's OPFS I/O worker, and the browser
frees every handle the worker held once it exits. The workspace lock stays held until the page
proves that exit. Firefox can finish freeing the handles a moment after that proof, so every OPFS
access Waffle makes on the volume after a lock handoff waits out a handle still held, as described
below. Code outside Waffle that changes a volume's files directly must wait the same way.

When the page cannot prove the exit, the close fails with `EIO` and the workspace is stranded: no
hold of its lock in that realm (the kernel worker, or the page for its own opens such as
`workspaces.create`, `import`, `remove` and `eraseCorrupt`) lets go any more, and the browser frees
the lock with the realm. In the realm that stranded it, later opens, `remove` and `eraseCorrupt`
fail with `EIO` at once, while `list` and `inspect` keep working. Every other realm, including the
page when the kernel worker stranded the workspace, finds it open elsewhere, so `remove` and
`eraseCorrupt` there fail with `EBUSY`. The volume's share of the runtime OPFS handle budget stays
reserved until the stranding realm ends.

A stopping worker keeps its volume's share of that budget until its exit is proven. A volume or
catalog write that needs handles meanwhile, for example one of two `workspaces.create` calls made at
once, waits up to 20 seconds for handles to come free: from that worker, from a catalog write that
ends, or from any other volume. It fails with `EMFILE` at once when no handle is on its way back, for
example because the exit cannot be proven. Stopping its own runtime ends the wait, and so does
aborting the `workspaces.open`, `import`, `export` or `remove` call that needs the handles.

Such an abort ends only waits, such as those for OPFS handles, for another volume to give handles
back, or for the workspace catalog's lock, and then rejects the call. A catalog write that has begun
finishes first, so a `remove` that has marked the workspace deleted, or an `import` that has
published it, completes as if it was not aborted. An `import` aborted before that deletes its
unfinished workspace in the background, under the workspace's lock.
The unfinished workspace is never listed, and if the page closes first, or the deletion fails, the
next `list` or `create` deletes it.

After a lock handoff, the browser may still be releasing the previous owner's OPFS handles. Each sync
handle a runtime opens on its workspace volume, the `meta` handle at mount and each extent when it
is first used, waits for its file for up to `workspaceOwnership.handoffTimeoutMs` (default 20
seconds), counted from the start of that open. Workspace catalog files and the page's own volume
opens, such as the one `workspaces.remove` makes, wait the default 20 seconds. While the runtime
starts, the first contention on a file is reported as the `storage-handoff` startup stage, with
the browser's error as `detail`. Aborting `workspaceOwnership.signal`, disposing the runtime, or
closing the volume ends the wait at once. Removing a workspace's directory, in `workspaces.remove`
or `workspaces.eraseCorrupt`, waits out a handle still open below it for the default 20 seconds the
same way, then fails `STORAGE_HANDOFF_TIMEOUT`. Removing an extent file the volume reclaims waits
for the volume's handoff budget, then fails `EIO`.

Holding the lock means no live owner can hold these files, so contention here is a predecessor
still releasing its handles, never another tab. Chromium and Firefox report contention as
`NoModificationAllowedError`. WebKit reports it as `InvalidStateError`, which Chromium also raises
for unrelated failures. The first `InvalidStateError` an I/O worker meets starts a one-time probe:
the worker holds a sync handle on a new scratch file, `waffle-contention-probe-<uuid>` in the OPFS
root, tries to open a second one, and removes the file. The worker waits `InvalidStateError` out
only when the probe's second open failed with that same name and the file stays readable; otherwise
the open fails at once with `EIO`. A probe that fails also fails the open with `EIO`, and the next
`InvalidStateError` probes again. `NotReadableError` is retried within the budget.

When the budget runs out and every failure was contention, startup fails with `VfsError` code
`STORAGE_HANDOFF_TIMEOUT`, whose `detail` carries the browser's error name and message and the OPFS
file. After startup the wait is silent, and running out fails that I/O with `EIO`. Contention on a
workspace catalog file, and any other failure, fails with `EIO` naming the file and the browser's
error. If the initial OPFS root listing fails with `InvalidStateError`, Waffle compares that root
with a newly acquired root using `isSameEntry`. A match yields `STORAGE_RESTART_REQUIRED`.
A stale root, a failed comparison or the same error while opening a child gives an I/O error.
Retry the whole open to acquire fresh handles. Never clear site data automatically. See
[storage recovery](troubleshooting.md#vfserror-with-code-storage_restart_required).

There is no multi-tab sharing of one workspace. To move a workspace to a new owner, the old owner
disposes its runtime first or parks its hidden page (see
[Storage ownership](storage.md#park-a-hidden-page)). Tabs that open the same workspace use
`joinWorkspace` so one leads and the rest follow it.

## Formats

An OPFS volume is one file. Its first two blocks hold a root record each, and a new record goes over the
older of the two, so one of them stays whole. The rest is segments of 1 MiB. A segment holds blocks of
files and nodes of the tree of names, or a part of the log.

- **A save** writes what the files got, adds one group to the log, and flushes the file once. A group
  counts only when all of it is there.
- **A start** reads the tree that a root record names, and repeats the groups that came after it. The tree is
  written anew every few MiB of log, and for a few saves after that the two records name different trees. Then a
  start takes the older one, which has been on the disk for longer. It takes the newer one when the older one
  lacks a group or a part of its tree, or can't be opened. When both have damage, it takes the one that has what
  a start needs, and if both do, the one that lacks less. When that depends on something that can't be read just
  now, the start looks again.
- **Blocks that were given up** wait for four more flushes before anything is written over them. Some
  browsers don't say in which order a disk writes flushes, so a power cut can undo the last few.
- **The first save of a tab** also waits for five flushes, because a power cut could still undo what the tab has
  read. A tab that somebody looks at makes them ahead, once no program has read from the disk for 100 ms. Its
  first save then has one flush, like any other. A tab that opens in the background makes none until somebody
  looks at it. Only the first save itself makes them after a loss, when the two records name different trees, or
  when this tab is the first to find that a part of the last save can't be read. In that last case it writes
  both root records first, which say that the last save counts, and nothing else until they can't be undone.
- **A checksum** covers every block, also those of files. A read of a damaged block fails with `EIO`.

Whoever changes a volume writes a random number of its own into the record first. A hidden page that gave
the file up goes on with it only while its own number is still there. A page that only read has changed
nothing.

The record names the version of the format and the features that a reader must know. A runtime that doesn't
know one of them fails to open the volume with `VfsError` code `UNSUPPORTED_FORMAT`, and leaves the data
untouched. Open it with a runtime that understands its format. A volume whose first save never finished is
begun anew. See [A first start that stops](storage.md#a-first-start-that-stops).

## Durability

Writes return once the kernel worker has applied them. `await runtime.filesystem.flush()` syncs
the root to storage. `writeFileDurable(path, data)` writes the file and syncs before it returns a
`DurableWriteReceipt`, and throws `DurableWriteError` if either step fails. A memory root has
nothing to sync.

## How guests reach the kernel

Each guest process or thread gets its own lane: one fixed 69,632-byte `SharedArrayBuffer`, 4 KiB of
control words plus a 64 KiB payload area. The guest writes a request, rings the kernel worker's
doorbell and waits with `Atomics.wait` until the reply lands. Larger reads and writes move in
64 KiB frames. Lanes never grow, so a lane costs the same on Safari as anywhere else. See
[Shared-memory reservations](shared-memory.md).

The page's own calls, such as `runtime.filesystem.writeFile`, go to the same worker as
asynchronous messages.

All lanes of a process share its descriptor numbers, but a pipe end lives in the Worker that
created it, as a ring in shared memory. A lane that installs a pipe end hands the kernel its
reference to the ring. Another lane of the process, in its own Worker, reads, writes and polls that
end, and counts its unread bytes, with `ENDPOINT_IO` requests, which the kernel serves from its own mapping of the pipe. The
kernel asks the page for that mapping the first time it needs it and drops it once no end it holds
uses the pipe. A pipe a guest creates in its Worker reaches the page as a notice on its image's
attachment port, which the image counts before the lane installs an end, so the kernel's request
can arrive first. The request names the fs context that installed the end, and the page waits for
the notice by the rule a cursor request follows (below). The page serves a pipe only to an
installer of the root it was attached for. It checks each map and direct release request.
The kernel's ends that name a pipe it already maps share that mapping. A refused map is not kept, so
the next end that names the pipe asks again. While a process runs on after one of its threads
returned, the page ends that thread's Worker only once the notices it counted arrived, or after 60
seconds. If the notice can no longer arrive, a transfer fails with `ENOTSUP` and the page has
no reference to release. A refused release or a lost page is reported as a fault.

The last close of an end releases the process's reference. The closing lane does this itself
when it installed the end and no operation is using it. Otherwise the kernel releases the
reference once those operations finish.
A closing lane that goes away before it reads the reply leaves the release to the kernel. A process
with one lane makes no extra request, and the kernel never maps its pipes.

A close, or a `dup2` that replaces an end, returns once the end it closed is released, so every
thread then sees the end of file, the `EPIPE` or the hangup. For an end the kernel releases, its
reply waits for that release and for no other: a request that closes several ends starts every
release and waits once. An end another thread is still using is the exception, as on Linux: that
call keeps it open, and the close returns at once. The kernel releases the end shortly after that
call returns, so for a moment a thread can still see it open. A release that fails is reported and
the close still succeeds. A signal does not end the wait, so a close never fails with `EINTR`. The
descriptor number is free before the close returns, so a program must never close it twice.

When the page releases an end itself, the kernel acquires no mapping of the pipe. An existing kernel
mapping keeps the pipe's buffer from [being used again](shared-memory.md) until the kernel drops it.

An embedder that uses the filesystem client directly must not run a lane on the thread that answers
the kernel's requests, which is the page's. A close there would wait for an answer that only its own
thread can give.

A terminal's hold belongs to the process, and the closing thread gives it back to the process
owner itself, whichever thread opened the terminal. When the kernel gives it back instead, for
example because that thread went away, it sends the release and does not wait for the process
owner.

The first kernel request under a WASI grant binds the call to the open descriptions of its
descriptor operands. A sibling can close or replace either number immediately. The call continues
on the original entries, and the next call sees the new slots. Narrowing a live entry's grant
still takes effect on the next request. Closing a slot releases the process's POSIX record locks
on that inode immediately. A call that still holds the description delays its final close,
including release of its OFD locks and retirement of its pipe end.

A replacement before that first request can change which file the kernel acquires.
The acquired description determines whether a sequential write appends or uses the cursor.
A positioned read can fill the guest's inode cache only while its slot still has the
incarnation that supplied the cache key. A cooperative open keeps its temporary directory
and file handles in the runtime band so they cannot take a held operand's number.

A relayed transfer also names the slot incarnation that supplied its local view. If a
replacement won the race to the first request, the kernel declines the stale view before
moving any bytes or claiming a cursor. The caller looks up the new binding and checks its
rights. A transfer that has already blocked stays on the acquired description.

Each descriptor of a relayed end, a dup included, has its own grant. The kernel checks
`fd_read` to read, `fd_write` to write and `poll_fd_readwrite` to poll. A descriptor already
closed when the call starts fails with `EBADF`, and a grant without the right fails with
`ENOTCAPABLE`, even when another descriptor's grant has it. A blocked relayed read
or write waits on its process directory's wake word under the same stop and signal checks as a
local one, so a signal interrupts it with `EINTR` and a job stop parks it. A pipe created under the
process's root notifies that word, so the wait sleeps until the pipe changes. A pipe from elsewhere
notifies a word of its own, so the wait rechecks every 10 ms, as a local end of such a pipe does.
Exec and spawn carry a relayed end by its kernel slot, and fork copies it with the rest of the
table. The kernel clones the slot into the child or exec successor and reserves a ring reference
of the end for that process through the page's map of the pipe, which the new table holds as its
own: the end stays open until every process that holds it has closed it, and the parent's close
never unmaps the child's end. A borrowed [Phase 1 child](host-abi.md#fork-phase-1) uses the parent's reference
and its close releases nothing. Its exec successor reserves its own for the ends it keeps by slot.
The child's lanes reach the end through the relay. A successor whose exec rolls back releases its
references. The child's reads and writes each take an `ENDPOINT_IO` round trip, which a ring-mapped
end does not. Pipes a guest creates inside its own realm, which no page serves, hand the kernel no
ring: their ends release themselves on close as before.

A FIFO's ends are pipe ends the kernel itself holds. The kernel opens them:
the first open of a FIFO with no ends asks the page for a new pipe, charged to the opener's root,
and every end of every process reserves on that pipe under one holder pid,
`KERNEL_FIFO_HOLDER_PID` (`0x7fffffff`), which the process table never issues. The pipe's
references are the FIFO's reader and writer counts, and the node keeps how many readers and
writers have ever arrived. A blocking `O_RDONLY` waits until a writer arrives and a blocking
`O_WRONLY` until a reader does; a reader or writer already open counts, and so does one parked on
the other side, so an opener that arrives and leaves again still releases it. A handled signal ends
the wait with `EINTR`, or restarts it when the first handler that runs is `SA_RESTART`, unless the
partner already arrived, and a job stop parks the waiting opener until it continues. `O_WRONLY | O_NONBLOCK` with no reader
fails with `ENXIO` before any pipe is made, `O_RDONLY | O_NONBLOCK` opens alone and polls without a
hangup until a writer arrives, and `O_RDWR` never waits. Every lane, the opener's included, reaches
a FIFO end with `ENDPOINT_IO`. When the last end closes the pipe retires, and its unread bytes go
with it: the next open makes a fresh pipe. A reader sees end of file only once no writer is open,
as on Linux, and a reader that stays open while writers come and go keeps reading each new writer's
bytes after that. The pipe stays charged to the root that made it: an end held in another root keeps
the retired creator root's charge until it closes, as Linux keeps a pipe inode while any holder
lives. Exec, spawn and fork carry a FIFO end by its kernel slot. Every copy refers to the one open
file description, which holds the end's place in the reader and writer counts, so the other side
sees end of file or `EPIPE` only when the last copy in any process closes.

A `posix_spawn` file action can open a FIFO. The kernel resolves the name once, so renaming or
unlinking the FIFO while the action waits cannot redirect the open. The child owns the new end.
If the FIFO needs a new pipe, the page charges it to the spawning process's root. The kernel
keeps the unfinished child private and frees the owner's filesystem lane for other spawns and
exits. A second spawn can therefore open the other end. If a later action fails, the kernel
closes the child's ends before it reports the error.

`O_EMPTY_PATH` and the page's own file calls still refuse a FIFO with `ENOTSUP`. A runtime
whose page serves no pipes cannot create the backing pipe and returns `ENOTSUP` too.

A synthetic `/etc` file has the same text in every Worker, so another lane builds it itself and
shares only its open description's offset. The lane that opens the file posts the offset's 8-byte
cell to the page on its image's attachment port, under a random id that the file's kernel slot
carries. The image counts the post as it counts a pipe notice, so an exec or stop waits for it,
and a refused install withdraws it. Another lane reads, seeks, tells and polls with
`ENDPOINT_IO`, which the kernel runs on the cell: it asks the page for the cell the first time it
needs it, waiting for the post if the request arrives first, and drops it, and tells the page to
drop it, once the description is gone. The request names the fs context that installed the
description. A cell posted under another root is not served for it, whether the request found it
posted or waited for it. A read already waiting for the cell keeps its description even if a
sibling closes the last slot. The read finishes once the cell arrives, then releases the cursor.
A new read on a closed slot fails with `EBADF`. The installing lane counts its post before
installation, so by the time a request arrives the post is counted on its image. While an image of the root still has counted notices in flight, the request waits. Once
none does, an id still unknown was lost with an image whose stop gave up waiting for it: the page
answers with nothing, and every operation on that description from another lane fails with `EIO`,
while the opening lane keeps its own offset. A post that arrives after its description is gone
is dropped on arrival. `fd_read` claims the span it reads, so reads from both lanes never overlap.
`fd_seek` needs `fd_seek` in the slot's grant, and reading the offset (`fd_tell`, or `fd_seek` by
0 from it) either right; polling needs the right to poll. A root's retirement drops every cell its
processes posted, including one whose lane was killed before installing it.

The root's stdio under the default launcher are its page terminal destinations, and their kernel
slots name the destination. Another lane writes them through its own terminal output buffer,
which the page delivers to the same destination in the order the writes happened, and reads stdin
as end of file, as the first lane does. A host stream with no destination, such as a stream an
embedder passes as a Worker's stdio (`WorkerExecutor.stdio`) or the `Wasi` callback terminal, is a
callback in the Worker that made it: I/O on it from another Worker fails with `ENOTSUP`.

A pseudoterminal endpoint belongs to the process owner, which keeps its holds per process epoch
rather than per lane. The lane that installs one hands the kernel the epoch's hold. Another lane of
the process reaches the endpoint through its own image's owner request area, which the owner
serves only while the epoch holds it, so reads, writes, polls, `isatty` and ioctls such as termios
and window size behave as in the lane that opened it, and `fstat` of one opened through `/dev/tty`
names that device. A blocked read ends when the process does. A thread other than the main one
takes no catchable signal: its blocked read keeps waiting through one, which stays pending for the
main thread, and only a fatal signal, a stop or a continue reaches its wait. A handled continue
wakes it to wait again rather than failing it with `EINTR`. In a background job it counts SIGTTIN
and SIGTTOU as blocked whatever its own mask holds, as a Linux thread that blocks them does: its
read of the controlling terminal fails with `EIO` and its write goes through. The process's last slot of the endpoint
decides when the hold goes. The lane that closes that slot releases it when it installed it;
otherwise, or when that lane goes before reading its close reply, the kernel tells the page,
which hands the release to the owner. The epoch's end releases every hold it kept, so a release
that arrives after it does nothing. An exec moves the holds of the endpoints it carries to its
successor. Spawn, and an exec from a thread that reached the end through the relay, refuse a
relayed synthetic file or terminal with `ENOTSUP`. An exact exec carries one the calling thread
never used: the new image gets its own transfer of a terminal and shares a synthetic file's offset.
A process that wakes from an idle sleep relays neither: its sleep capture keeps the flags and offset
cells its last image mapped, by the kernel's description id, and the new image maps them again as it
adopts the slots. Its spawns, forks and execs carry a terminal or synthetic file as they did before.

If the kernel cannot release a reference it holds, because the page could not map the pipe, refused
it or the relay failed to load, the page reports it as a runtime error. A pipe the page no longer
has leaves no reference to release. A lost filesystem kernel ends the processes whose lanes it
served, so their rings go with them.

## Unit tests without a browser

`@waffle-os/runtime/testing/filesystem` runs the kernel's file store in the Bun or Node test process
without a browser or Worker. It uses the same rooted filesystems, handles and errno codes as a runtime.
The test filesystem has no `watch()` method. To watch a directory, use
[`runtime.filesystem.watch()`](#watches) on a full runtime.

```ts
import { Errno } from "@waffle-os/runtime"
import { createTestFilesystem } from "@waffle-os/runtime/testing/filesystem"

const fs = await createTestFilesystem({ storage: "disk" })
const project = await fs.root("/")
await project.mkdir("src")
await project.mkdir("src").catch((error) => error.errno === Errno.EEXIST) // true
await fs.dispose()
```

`root`, `sync` and `reconcile` match `runtime.filesystem`. `storage: "memory"`, the default, keeps
files in memory with a 64 MiB budget you can change with `maxBytes`. `storage: "disk"` keeps them in
the format of saved workspaces, on a disk in memory, so `durability: "durable"` publications return
receipts. `dispose()` ends it as `runtime.dispose()` ends a runtime. The runtime and its Workers never
import this module.

## Synthetic `/etc` files

Every root serves read-only `/etc/hosts`, `/etc/resolv.conf` and `/etc/services` without storing
them, and a physical file at the same path replaces the synthetic one. A memory root also serves
`/etc/machine-id` with a random machine ID for the runtime's lifetime; set `filesystem.machineId`
to choose the value, or to serve it from a persistent root. The rules are in
[Host ABI](host-abi.md#synthetic-etc-files).

## `/proc`

See [process and device files](reference/procfs-devfs.md#proc) for per-process
entries, system counters and reads across exec, exit and reap.

See also [Persist the filesystem](guides/persist-the-filesystem.md),
[Committed filesystem watches](#watches) and [Startup observation](runtime-startup.md).
