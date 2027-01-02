# Filesystem storage

The page and WebAssembly programs use the same files. The kernel keeps names,
open files and cached data in shared memory. One disk Worker reads and saves
the persistent volume. See [how a program waits](architecture.md#how-a-program-waits).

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
diskfs root, which stores its files in a single OPFS file (see
[Where the files are](storage.md#where-the-files-are)). If OPFS
or Web Locks are unavailable or denied, startup fails with `StorageUnavailableError`
(`STORAGE_UNAVAILABLE`) instead of falling back. Contradictory settings (such as `storage: "memory"`
with a `diskfs` mount at `/`, or `storage: "opfs"` with a `tmpfs` there) fail with `VfsError` code
`INVALID_VFS_SETTINGS`.

The [escaped workspace name](storage.md#where-the-files-are) must have 1 to 200 characters.
An empty name fails with `EINVAL`, a longer one with `ENAMETOOLONG`.

Time zone data needs no mount. When the filesystem has no `/usr/share/zoneinfo`, that
path serves read-only zone files, and `/etc/localtime` links to the runtime's zone unless
the file exists. Neither writes to the root volume or appears in a directory listing. A
real `/usr/share/zoneinfo` replaces the served one as a whole, and `/usr` must be a directory. Applications can link
`/usr/bin` or `/bin` to the directory that holds their programs. A watch keeps the directory it was opened on, so one on the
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
workspace over. A file that also has a name elsewhere keeps that one. Only when the workspace has no number left for a new file
does a start keep the old files in `/tmp`, and programs can remove them. A page can mount a `tmpfs` at `/tmp`. Its files stay in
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
- **`unmount(id)`** deletes all files of a `tmpfs`. It fails with `EBUSY` while a file or folder in it is open or mapped,
  while it is a program's current directory, and while another mount is in it. A file that is mapped with `mmap` counts until
  it has been let go, also when nobody has it open any more. That can be a moment after the last program has unmapped it or
  ended, so `unmount` can still fail right after the end of a program and work a little later. The root can't be unmounted.
- **`list()`** answers at once, with an empty list until the runtime has started. It names each mount by the path that it has
  now. After the runtime has lost its workspace, it throws.
- **Limits.** `filesystemBudget.tmpfsBytes` is what all `tmpfs` mounts may have together, and `maxBytes` what one of them may
  have. Both count in pages of 4 KiB. A write past them fails with `ENOSPC`. Without a budget it is 512 MiB. Without a saved
  root, the files of the root count too, see [Without storage](storage.md#without-storage). A file of more than 28 KiB also
  takes pages that say where its contents are, about one for each 4 MiB. The time zones in `/usr/share/zoneinfo` don't count.
- **How many files.** A page can keep 8,192 files, directories and links in memory at once, with 16,384 rows for names.
  Saved directories can leave memory to make room. An open or watched file keeps the names in its directory and every parent
  directory in memory together. If they don't fit, opening a saved file can fail with `ENOMEM` and creating one can fail with
  `ENOSPC`.
- **Files in one directory.** A directory has either all its names in memory or none, so one directory can have about 8,000
  files, also on a saved disk. The exact number depends on what else is in memory. Once the tables are full and nothing can
  leave memory, creating another file fails with `ENOSPC`. `@mui/icons-material` 9.6.0 has 43,008 files in one directory, so it
  can't be installed. `@tabler/icons-react` 3.65.0 has 7,188 files in `dist/esm/icons`. One open or watched file in another
  directory with 1,000 files can leave too little room to bring those icons back from the disk. Looking one up then fails with
  `ENOMEM`.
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

`runtime.filesystem.root(path, options)` returns a `RootedFilesystem` confined to one directory
of one mount. `..` stops at the root, and a path that would cross into another mount fails with
`EXDEV`. By default the page opens the directory as root, as a system installer would.
Use `asUser: true` for files that programs should be able to keep editing.

```ts
const folder = await runtime.filesystem.root("/work", { asUser: true, symlinks: "reject" })
try {
  const { version, mode } = await folder.stat("notes.txt")
  await folder.replaceFile("notes.txt", new TextEncoder().encode("Updated\n"), {
    mode,
    ifVersion: version,
    operation: crypto.randomUUID(),
    durability: "visible",
  })
} finally {
  await folder.close()
}
```

The kernel checks paths with the program user's permissions from the first lookup. New files, directories and symlinks
belong to that user. A replacement also belongs to that user, even if the old file belonged to someone else.
For a stage the folder that publishes it determines the owner. `linkFrom` between folders with different starting
users fails with `EPERM`.

Symlinks are followed inside the root by default. Two options tighten that:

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
sits anywhere inside the tree. A tree may be 16,384 directories deep. A deeper one fails with `ENOTEMPTY`. A large tree goes in several steps, so another error can leave a part of it. So can a volume
that is mounted in the tree meanwhile: the call fails with `EBUSY` then too, and nothing in the volume is removed.

To move the file, folder or link you selected, pass the version from `stat(from, { follow: false })`
to `rename(from, to, { ifVersion: version, noReplace: true })`. The rename checks both names as it
makes the change. A different source version gives `ESTALE`, a missing source gives `ENOENT` and
an occupied destination gives `EEXIST`. The version belongs to one name, even when another name
points to the same file. If you repeat a completed move and the old name is still absent, you get
`ENOENT`. The first move stands.

A directory version covers the directory itself. Adding or removing a name changes its modification
time and can make a selection stale. Editing an existing child in place leaves the directory version
alone. The directory moves with the edited file inside.

With `unlink(path, { recursive: true, ifVersion: version })`, the check covers the named entry at the
start of removal. An absent name still returns `false`. When the directory is nonempty, the call
keeps emptying that same directory even if someone moves it. It never switches to a replacement.
The version does not protect individual children from removal.

### Programs that change the tree meanwhile

Each call follows its path and makes its change while it holds the kernel's lock, as if both were one step. A program that
swaps a directory for a link at any moment can make the call fail or find nothing, and never leads it out of the folder.

When the folder starts as root, the page stays root behind a link only if no program can have made
that link: the link belongs to root, and so do the directories on the way to it, which nobody else can change. That is so
for `/bin -> usr/bin` in most systems. Behind any other link the page can do what a program can, and fails with `EACCES` or
`EPERM` where that is not enough. The same holds for a second name (a hard link) that a program can have given a file of
the system. `rename`, `unlink` and `replaceFile` change only the name in that case, never the file.

### Open files and locks

The page's process can have at most 1,024 files open at once. All rooted folders of a
runtime together can have at most another 1,024. An open beyond that limit fails with `EMFILE`.
Close files as you finish with them. Closing the folder leaves those files open.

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
  `EISDIR`.
- `writeFile` makes the directories on the way. `remove` takes a directory away with everything in it,
  up to 16,384 directories deep. It fails with `ENOTEMPTY` for a deeper tree, of which a part can be gone then.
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
- contents that are shorter than the old ones,
- a file that a program has mapped with `MAP_SHARED`, now or earlier.

Between two of them:

- Somebody who reads the file can see a mix of old and new contents, or a part.
- What a program writes to the file can end up mixed with what the page writes. `ifContent` doesn't prevent that. It is
  compared together with the first change, and the others follow without a look. `writeFile` still succeeds.
- The disk can save the file as it is at that moment. When the tab closes or crashes then, the file stays like that.
  So it does when `dispose()` ends a write that hangs for more than five seconds, and that call then fails.
  `writeFileDurable` doesn't prevent it either: it only says when everything is saved.
- The disk can turn out to be full. Then `writeFile` fails, and a file that was there before can have new bytes followed by
  old ones.

Without room for the new contents, `writeFile` fails with `ENOSPC` and the file keeps what it has. A program of the system, or
a file whose contents are still to come, has nothing to go back to once the first change is made. So for these the page looks
first whether the new contents fit. How much a disk still takes, it only knows once a save has found the disk full. So when that
happens during the write, or others take the room meanwhile, such a file is left with a part of the new contents.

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
You can ask for durability on a repeat. Changing the starting user, destination, contents or conditions for a remembered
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

After a restart, `fillPending` may need to search the folder for a file by its number. It skips
subdirectories the caller cannot list. If all names for the file are inside skipped directories,
the search returns `ESTALE`. If the caller cannot list the starting folder, it returns `EACCES`.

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
same file system. By default `/tmp` is on the root volume. If you mount a separate
`tmpfs` there, a move from it to the root fails with `EXDEV`.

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

For a [Linux host directory mount](guides/node-host.md#use-a-linux-directory),
only guest programs can access the host files. Watch them on the host.

Guest watch imports are described in [Host ABI](host-abi.md#guest-filesystem-watches).

## Directory pages

Start `fd_readdir` with cookie 0. Cookies 1 and 2 follow `.` and `..`.
Later cookies identify the last name returned in that descriptor scope.
The next page starts after that name, so inserting or removing an earlier
entry does not shift the scan. A scan does not freeze the directory.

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

`/dev/shm` holds ordinary files in memory. Programs can share a file by
name, use `read` and `write`, and [map it](guides/shared-memory-files.md) as shared.

## Workspace leases

The disk Worker takes an exclusive Web Lock before opening the volume file.
With `onBusy: "error"`, a busy workspace fails startup with `WORKSPACE_BUSY`.
Set `workspaceOwnership.reloadGraceMs` to give a closing page time to release the lock
(default 0). With `onBusy: "wait"`, the runtime waits for the lock without a deadline.
Pass `workspaceOwnership.signal` to cancel startup.

After a clear of the site's data a browser can leave the Worker of a closed or reloaded page holding the lock for good.
The next startup then takes the lock over after about two seconds. It does so only when that page is gone and the
Worker's file is too, so a Worker that may still be saving keeps its workspace. With `onBusy: "error"`, startup waits
up to two seconds more in this case. If the browser is slow to answer, it can still fail with `WORKSPACE_BUSY`, and
works when it is tried again.

Even after the lock is free, the browser may still be closing the old file handle.
The `storage-handoff` [startup stage](runtime-startup.md) reports this wait.
The runtime retries for up to `workspaceOwnership.handoffTimeoutMs` (default 20 seconds).
If the file stays busy, startup fails with `STORAGE_HANDOFF_TIMEOUT`.
The error's `detail` identifies the file and the browser error.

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

Writes return once the kernel has applied them. `await runtime.filesystem.sync()` syncs
the root to storage. `writeFileDurable(path, data)` writes the file and syncs before it returns a
`DurableWriteReceipt`, and throws `DurableWriteError` if either step fails. A memory root has
nothing to sync.

## How guests reach the kernel

An ordinary Wasm program calls the kernel in its Worker. The kernel can answer
a cached read there. If a read needs the disk, the program suspends while
the disk Worker brings the data into memory. Programs with their own JavaScript
use [a separate Worker](guides/program-adapters.md).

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

## Files in `/etc`

At startup Waffle creates `/etc/hosts`, `/etc/resolv.conf` and `/etc/services`
if they are missing. They belong to root and have mode `0644`. Edits on a
saved volume survive a restart. Set `filesystem.machineId` to write a specific
`/etc/machine-id`. A memory root gets a random ID by default.

## `/proc`

See [process and device files](reference/procfs-devfs.md#proc) for per-process
entries, system counters and reads across exec, exit and reap.

See also [Persist the filesystem](guides/persist-the-filesystem.md),
[Committed filesystem watches](#watches) and [Startup observation](runtime-startup.md).
