# Storage ownership and lifecycle

## Before you upgrade

This checkout opens `memory` and `opfs` roots. The [OPFS catalog](adr/011-opfs-workspaces.md)
cannot discover IndexedDB workspaces. [Export old data before upgrading](reference/compatibility.md#move-an-existing-workspace)
and keep the original until you verify the restored files.

## A runtime's own workspace

The runtime owns its filesystem worker and, for a persistent root, the workspace lease. Pick the
root with `filesystem.storage`, `filesystem.name` and `filesystem.onBusy` (see
[Filesystem storage](vfs.md)).

```ts
const runtime = createRuntime({
  filesystem: { storage: "opfs", name: "project", onBusy: "wait" },
})
await runtime.filesystem.ready()
```

`ready()` resolves once the kernel worker has mounted the root, and rejects with the startup error,
such as `VfsError` code `WORKSPACE_BUSY` or `UNSUPPORTED_FORMAT`. `@waffle-os/runtime` exports the
codes as `VfsErrorCode`, so `error.code === VfsErrorCode.WorkspaceBusy` needs no string copy.
`runtime.filesystem.state.status` moves through `"opening"`, `"ready"`, `"failed"` and `"disposed"`.

| Error                                             | Meaning                                                                                                                                                                                                                                            |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `VfsError` code `WORKSPACE_BUSY`                  | Another owner holds the workspace's Web Lock. Only a refused lock reports this, at startup or from `runtime.mounts.mount()`. `workspaces.open()` fails `EBUSY`.                                                                                    |
| `VfsError` code `STORAGE_HANDOFF_TIMEOUT`         | The lock was granted, but an OPFS file stayed held by another handle for the whole handoff budget (`workspaceOwnership.handoffTimeoutMs`), usually a closing tab or worker. `detail` names the file and the browser's error. Retry.                |
| `VfsError` code `STORAGE_RESTART_REQUIRED`        | The initial OPFS root listing failed with `InvalidStateError` and the root matched a newly acquired one. `detail` carries the path and browser error. Reopen the workspace and restart the browser if needed. Never clear site data automatically. |
| `VfsError` code `CORRUPT_DISK`                    | The volume is damaged, or was in use and has lost both its root records. `workspaces.eraseCorrupt(name)` erases a named root so the next boot formats it fresh. [A first start that stops](#a-first-start-that-stops) does not cause it.           |
| `VfsError` code `IO_ERROR`                        | A page-side operation such as `workspaces.list()` encountered an invalid OPFS handle and could not confirm a failure of the current root. Retry the operation to acquire fresh handles.                                                            |
| `VfsErrnoError` `EIO`                             | Any other storage failure. A failure opening an OPFS file names the file and the browser's error in the message.                                                                                                                                   |
| `StorageUnavailableError` (`STORAGE_UNAVAILABLE`) | The browser denies OPFS or Web Locks.                                                                                                                                                                                                              |

If the kernel worker stops by an uncaught error or a silent `self.close()`, pending and later calls
reject, the status becomes `"failed"`, and `dispose()` still completes. The page learns of a silent
exit from a Web Lock the worker holds for its whole life. The watch starts when the worker's answer
that it holds the lock reaches the page: an answer the worker sent before it stopped still counts,
so only a worker whose answer never arrives goes undetected, and a script that fails to load still
reports an error. Other code on the origin can steal that lock, which fails the filesystem the same
way; it cannot let a second kernel write to the workspace while the first one runs. Code that
steals the lock can also hide a later silent exit, since the worker reports the theft only while it
runs; the workspace lease, which the worker holds until it really ends, keeps the data safe.

`flush()` syncs the root. `writeFileDurable()` writes and syncs one file. `runtime.dispose()` stops
the processes, retires the guest lanes, closes the volumes and releases the lease, so the next
owner can open the workspace.

## Workspaces without a runtime

Use the browser API to list saved projects without starting the runtime.

```ts
import { workspaces } from "@waffle-os/runtime/workspaces"

const listing = await workspaces.list()
```

Use `createBrowserWorkspacesApi()` to create a separate browser API.
For `createWorkspacesApi(deps)` the caller supplies
the catalog store and the volume lease provider, plus an optional removal backend.

| Method                     | What it does                                                                                      |
| -------------------------- | ------------------------------------------------------------------------------------------------- |
| `create({ name })`         | Records a new workspace in the catalog.                                                           |
| `list()`, `inspect(id)`    | Read the catalog only. With `{ liveness: true }` they also report `openElsewhere`.                |
| `setMetadata(id, data)`    | Replaces the app's metadata on the catalog row, without opening the workspace.                    |
| `open(id, options)`        | Takes the exclusive lease and returns a session with a `RootedFilesystem`. Honors `onBusy`.       |
| `remove(id)`               | Takes exclusive authority, marks the volume deleting, removes its data, then updates the catalog. |
| `eraseCorrupt(name)`       | Erases a named root whose mount fails `CORRUPT_DISK`, so the next boot formats it fresh.          |
| `export(id)`               | Returns a `ReadableStream` of a `WAFDA001` archive.                                               |
| `import(stream, { name })` | Builds a new workspace from a `WAFDA001` archive and adds it to the catalog only once it is done. |

`remove` needs the optional removal backend and fails with `ENOTSUP` without one. An interrupted
removal finishes on the next attempt.

A removal can stop before it finishes, for example when the page closes mid-removal. The two-slot
OPFS workspace catalog (see [Where the files are](#where-the-files-are)) keeps the removed id hidden from
`list()` and `open`, and its `listRecords()` read reports it as `pendingRemovals` beside the
records. The next `list()` or `create()` finishes those removals and any abandoned drafts in the
background, without delaying the call, under the same exclusive lock `remove` takes. A workspace
another owner holds is left alone until a later sweep. Once the sweep holds `id`'s lock, the first
`remove(id)` joins that in-flight removal and returns its result or failure, and any other caller
fails `EBUSY` until it settles. A sweep refused the lock leaves `remove(id)` to try the removal
itself, unless its `signal` aborted meanwhile.

`remove` and the sweep never delete a volume that a newer Waffle wrote. Under the workspace lock,
`remove` opens the OPFS `meta` synchronous access handle exclusively and inspects its superblock
slots before modifying the catalog: a newer schema fails with `UNSUPPORTED_FORMAT` before anything
changes. For an active or deleting workspace, empty or malformed `meta` bytes fail closed with
`CORRUPT_DISK` without modifying the catalog or deleting storage; only abandoned `draft` cleanup
permits missing, zero, or torn `meta`. A workspace whose OPFS directory does not exist at all has
nothing to protect, so `remove` only records its removal. If that is interrupted and a directory of
that name appears, the next attempt deletes it only after the same check of its `meta`. A `meta`
handle that a closed page's worker still holds fails `remove` with `STORAGE_HANDOFF_TIMEOUT` after
the 20-second handoff budget, again before anything changes. Once authorized across both catalog
slots, `remove` closes `meta`, deletes the volume's OPFS directory recursively, and records the
terminal `deleted` tombstone in both slots. Once the first of them is written, the directory is never
deleted again: if one of that name comes back, it stays and takes up space, and no later call or sweep
removes it.

## A first start that stops

A named root is one file in OPFS. Its first save writes a root record at the start of the file, and two
such records take turns from then on. A crash, or storage that is full, can stop a start before that. The
next start begins anew, so the site works as soon as there is room. Nothing is lost, since the volume
never held anything.

After a power cut, the last few saves can be missing from the disk, also those that `fsync` has
confirmed: some browsers don't say in which order a disk writes them. For a volume that was saved no more
than four times in its life, those can be the ones with both records. What counts is the number of saves,
not how old the volume is or how often it was opened. A start without a record looks at the rest of the
file:

| The file has                                           | The start                                                       |
| ------------------------------------------------------ | --------------------------------------------------------------- |
| No record or a part of the first one, and nothing else | Begins anew                                                     |
| No record, and only the first four saves of a volume   | Begins anew, and tells the page that all that was saved is gone |
| No record, and any save after the first four           | Fails with `CORRUPT_DISK`, and changes nothing                  |
| A damaged record, and no whole one                     | Fails with `CORRUPT_DISK`, and changes nothing                  |

So a power cut never leaves a new site that can't start, and a volume that was saved more often than that
is never begun anew. When only its records are gone, the contents of its files are still in there, but a
rescue needs a whole record too, so there is no call yet that gets them out.

## Erase a corrupt named root

A named root (`filesystem: { storage: "opfs", name }`) lives outside the catalog, so `remove` cannot
reach it. When its `ready()` fails with `VfsError` code `CORRUPT_DISK`, dispose the runtime and call
`workspaces.eraseCorrupt(name)`, then boot again: the next boot formats an empty volume. Everything
in the volume is lost, so export what still matters first if you can.

```ts
await runtime.dispose()
await workspaces.eraseCorrupt("project")
const fresh = createRuntime({ filesystem: { storage: "opfs", name: "project" } })
```

`eraseCorrupt` takes the workspace lock without waiting and fails `EBUSY` while any owner holds it.
Holding the lock, it opens the volume the way a boot does and deletes
the volume's OPFS directory only if that open fails `CORRUPT_DISK`. That verdict comes only
from what the volume holds: a superblock, record or page that fails its checks, an extent file
that is missing or too short for a committed block, or extent files with no `meta`. A failed read
keeps its own error, so a file still held by a closing page (`STORAGE_HANDOFF_TIMEOUT`), an I/O
failure (`EIO`) or denied storage (`STORAGE_UNAVAILABLE`) propagates and nothing is deleted. A
newer build's volume fails `UNSUPPORTED_FORMAT` and is never deleted. A volume that opens fails
`EINVAL`; like any boot, the open first finishes the volume's crash recovery. A catalog id fails
`EINVAL`: catalog workspaces are removed with `remove`, which never deletes a corrupt volume. A
name with no volume resolves without doing anything. Before each attempt to delete, it checks the
OPFS root: if the root has changed, the call fails with `OWNER_LOST`, and the page needs a reload.
`createWorkspacesApi` without OPFS fails `ENOTSUP`.

## Dispose a runtime

When a runtime's disposal begins, it first asks its filesystem kernel to end every wait that only
another owner, a change or the page could end. Waits for another owner's workspace lock, a startup's
included, fail `ECANCELED`. The kernel interrupts every blocking file lock wait, and any later one
that would block: a lock on a page file handle fails `EINTR`. A guest's `flock` or `fcntl` wait is
interrupted the same way, but the guest sees `EINTR` only while its lane can still answer; disposal
retires a runtime's guest lanes, so those guests see `OWNER_LOST`. Watch reads end, a later read of
an ended watch included, and a watch opened later ends at once. Once the page's own work is done,
the kernel also interrupts any guest still waiting on a pipe, terminal or socket, so a filesystem
used without a runtime ends those waits too. From then on `filesystem.shutdownTimeoutMs` (default
10,000 ms) limits how long the page may see no answer and no finished storage call while any request
waits on the kernel. Each answer restarts that time. So does each finished storage call the page
sees, such as opening, writing, flushing or closing a file, whether it succeeded or failed, so a
slow disk can take longer in all. The page looks for finished calls ten times per limit, and the
time restarts when it sees one, not when the call finished. So a stuck kernel can be stopped
somewhat later than the limit, and later still if the page itself was paused. Waits on guest code,
such as an open filesystem section, never count. A kernel the page hears nothing from for that long,
or one that cannot be sent that first request, is stopped, which releases its workspace locks, and
`dispose()` rejects saying writes it had not synced may be lost. A single storage call that takes
longer than the limit can cause that too: the page cannot tell a slow call from a stuck one. Raise
the limit for such a disk. It takes a number of milliseconds from 0 to 2,147,483,647, the longest
delay a timer honors; anything else, `null` included, fails `EINVAL`.

Storage calls that disposal does not wait for must not hide a stuck volume for ever. So once disposal
begins, the filesystem of every runtime view is revoked, and a volume whose background save failed
retries it once more. A volume with unsaved writes starts saving at once, without the usual short
delay. Neither waits for other volumes. Then every volume's final sync runs at once and saves what is
left, or `dispose()` reports it. That includes a volume unmounted with `{ detach: true }` that
something still holds open. So a stuck disk does not keep a file that was just written to another
volume from being saved.

After a volume's final commit, its OPFS handles go with its I/O Worker. The page stops that Worker
and releases the workspace lock only once the Worker's exit is proven. Firefox can finish freeing
the handles a moment later, so the next owner's opens and removals wait for them within the handoff
budget. Closing the handles one by one would cost Firefox a storage round trip for each.

`dispose()` rejects when it could not save a volume, whether the volume is still mounted or was
detached first, and the message names each workspace. `unmount(id, { detach: true })` returns while
a file or root still uses the volume, and the close that ends that use may belong to a program with
no way to hear of a failed commit. So `dispose()` rejects even if a page's own `close()` already
rejected with the same failure. It does not repeat what `unmount()` reported as the volume closed.
An `unmount()` whose own commit fails leaves the volume mounted, so `dispose()` still reports that
one. To learn of a failure sooner, call `sync()` on a root or file, or `filesystem.sync()`. That
covers detached volumes too. Called while the last close is still saving one, it waits for that
commit. If the last close of a volume lost writes, the syncs that run meanwhile fail, or else the
next one does. After that, syncs no longer report it. An `unmount()`, a `close()` or an earlier sync
that already failed with the same cause does not count, so you can hear of one failure twice.

### Start another runtime on the same page

A call to `dispose()` can reject while a Worker is still stopping. A final sync error can also
reject the call after the Worker has stopped. Keep the error for reporting whether the save
succeeded. To decide whether to start again, read `runtimeAvailability()` from
`@waffle-os/runtime`. It also works when `createRuntime()` threw before returning a runtime.

- `RuntimeAvailabilityState.Free` means the page has no owner. Only `createRuntime()` claims it.
- `RuntimeAvailabilityState.Held` covers a running runtime, startup and unfinished cleanup.
  Start disposal before waiting for your own runtime. Await `snapshot.changed(signal)` and read
  `runtimeAvailability()` again. Another owner may have claimed the page.
- `RuntimeAvailabilityState.Unavailable` means cleanup failed and the page remains occupied.
  `snapshot.error` holds the failure. End the start attempt.

Both occupied states offer `snapshot.released(signal?)`. Capture the snapshot before disposal
to release a resource when that particular owner leaves, even if a later stop attempt succeeds.
Aborting either wait rejects it with the signal's reason and leaves shutdown running.

### Cleanup functions

An app can add its own cleanup with `runtime.onDispose(cleanup)`, and a program package has a `dispose`
hook. They run after all programs have ended: the packages' hooks first, side by side, then the
`onDispose` functions one after the other, the last registered first. They may use files, and what
they write is saved.

`dispose()` waits for each of them, however long it takes. `shutdownTimeoutMs` doesn't end that wait.
Until the last one has ended, the storage and the page stay taken: no other tab can open the
workspace, and the page can't create another runtime. So a cleanup that waits for something outside,
such as a server, needs a time limit of its own:

```ts
runtime.onDispose(async () => {
  await fetch("/session/end", { method: "POST", signal: AbortSignal.timeout(5000) });
});
```

One that never ends keeps everything until the tab is closed.

## Room on the disk

For a file in a saved volume, `statfs`, `fstatfs`, `statvfs` and `fstatvfs` count in blocks of 4 KiB:

- `f_blocks` is how large the volume can get: the length of its file, and what the browser says it would
  still let the site store. The runtime asks for that when it opens the volume. Once the browser has
  refused more, `f_blocks` is the length of the file. While the browser has not said anything, it is 4 GiB.
- `f_bfree` counts the blocks that nothing uses. Unsaved writes take theirs at once. The blocks of a
  deleted file come back with the commit that saves its end.
- `f_bavail` is what programs can still fill. It leaves out what the volume keeps for deletions, for its
  own records and for pages that are changed in memory. Writes fail with `ENOSPC` when it is used up.

For files [without storage](#without-storage), the same calls say `TMPFS_MAGIC`. `f_blocks` is then the
limit of 512 MiB, and `f_bfree` and `f_bavail` are what is left of it.

The browser's answer is an estimate, and other storage of the site counts too. So a write or a sync can
fail with `ENOSPC` before `f_bavail` is 0, and the counts are smaller after that.

## When storage is full

A write is saved by a later commit: `sync()`, `O_SYNC` or the background commit that follows a
change. The browser can refuse that commit, usually because the site's quota is used up. The kernel
then keeps the writes in memory and tries again:

- Reads keep returning the new data.
- Every `sync()` and `fsync` tries another commit, and fails with the cause, `ENOSPC` for a full
  quota, until one succeeds. No sync succeeds before the data is on disk.
- A call that adds data fails with the same cause: a write, a create, or a truncate that makes the
  file longer. Deleting, shortening, renaming, `chmod` and setting times still work, and the data of
  a file deleted before it was saved is not written anymore.
- The kernel retries in the background, at first after a second and then less often, up to every 30
  seconds, so the data is also saved when space is freed elsewhere.
- `unmount()` fails and leaves the volume mounted. The last close of a detached volume and
  `dispose()` try once more, and then report what they could not save. The data is then gone, as it
  is when the tab closes first.

Each 4 KiB block of data gets its place in an extent file when it is written, and the browser counts
how long those files are. Deleting a file that was never saved gives its places to the next data, so
that needs no more room. The next commit itself needs less room only if those places were the last
ones in an extent file; places with waiting data after them still count. Deleting the files written
last therefore helps at once.

Deleting a saved file frees its space only after a commit without it, about a second after the last
commit. While other writes wait to be saved, that commit has to fit those too. Each OPFS volume
therefore holds back 16 MiB of the site's quota, in a file named `reserve` next to its extents. A
commit that finds no room may use it in two cases:

- The volume then holds no more than before: what was deleted or cut short since the last commit is
  at least as much as what was written.
- After freeing everything that was deleted, also in earlier sessions, the volume and the site have
  room for a whole reserve again.

On a full site, delete at least as much saved data as is waiting for a sync. Allow some extra space
for the volume's own records. The next sync can then save both changes if the waiting data and
those records fit in the reserve and the free space together. If more is waiting, delete some of
that data too, or free space elsewhere on the site. The records take under half a megabyte on a
small volume and up to 6 MiB on a full 2 GiB volume with many small gaps.

The volume collects the deleted blocks and refills the reserve. Small commits can share a
collection while there is still room for the next delete. If the page closes between a large
commit and its collection, the next session checks for room before the first write. Opening the
volume itself does not wait for this collection.

The price is that new writes reach the limit up to 16 MiB earlier. Once the site has no more room,
a commit that adds data has to leave 16 MiB in the reserve and in free blocks inside the extent
files together. `chmod`, setting times and renames only rewrite records and may use the reserve like
a delete, unless those records grow.

A snapshot of a file larger than 256 bytes keeps the whole file data tree and the blocks waiting
to be saved when it opened. Even a delete of another file in that tree cannot free its blocks until
the snapshot closes. On the first shortage after reopening a volume, Waffle checks the extent file
lengths. Blocks a snapshot held only in memory never count as free space on disk.

The reserve is an empty file with a length: it counts against the quota but holds no data. WebKit
counts it twice, so there it takes 32 MiB. A volume takes it with the first commit that needs new
room, or about a second after another one, and keeps it between sessions. On a site with less room
it takes what fits, and asks for the rest after later commits, from a second to 30 seconds apart. If
the file cannot be opened, the volume saves without a reserve and asks again in the same way. A
delete that empties no whole extent file makes room inside the volume but gives none back to the
site, so after many small ones the reserve can stay smaller.

In a runtime's filesystem worker, a background commit runs after 40 ms of idle time, at most 5
seconds after the first unsaved change, or once buffered writes and visible staged publications
reach 4 MiB of unfrozen pending blocks. Visible publications overlap a running commit until
unfrozen pending blocks reach 8 MiB, unless a pending operation receipt needs that barrier to
settle first. Past 8 MiB, new writes wait for the running barrier before proceeding. Under
sustained writes, pending data plateaus near two epochs of about 16 MiB, plus open stages and
pinned snapshots. Discarded stages reclaim their unreachable unfrozen data and metadata pages in
memory without starting a commit. Aborting a stage always drops its live handle even if deleting
the on-disk stage record fails, leaving mount recovery to sweep that record on reopen. Complete-file
diskfs publications strictly under 256 KiB commit directly in one savepoint without opening stage
records, while files of 256 KiB or more stream through a stage outside the mutation queue so disk
spills do not block concurrent operations. Direct
`workspaces.open()` sessions run without a background scheduler, so their uncommitted writes stay
in memory until `sync()` or `close()`.

A failure while the commit itself is being made final is different: a flush that fails, a storage
Worker that stopped, or storage the browser took away. The kernel cannot tell then what reached the
disk, so it does not try again. Reads return the last saved data, and every later write and sync on
the volume fails until it is mounted again.

Each volume has its own 2 GiB limit, including filesystem records. Waffle keeps up to 1 MiB
within that limit for deletes, overwrites and changes to file attributes. This space comes out of
the volume's block budget and takes no extra site quota.

If a write still fails with `ENOSPC` after a collection, repeating it skips the scan of the
volume's trees. Waffle checks again for a smaller write, when deletes or shorter files free
space, when a snapshot releases blocks, or after a delay based on the cost of the last scan.

## Without storage

With `storage: "memory"`, all files of a runtime are in the page's memory and end with it.

- **Limit.** All files together can have 512 MiB. The volume's own records count too, and the limit
  is checked only when changes leave the shared memory, so files can end up a few MiB above or below
  it. The number of files has no limit of its own.
- **At the limit,** a call that adds data fails with `ENOSPC`. Reading, deleting and shortening still
  work, and what is deleted makes room again. The same happens when the browser has no more memory
  to give.
- **Memory** is taken as files grow, in parts of 1 MiB, and given back when they go. A page with few
  small files keeps them in the shared memory that it has anyway. For more, it starts the disk
  Worker from `/disk-worker.js`, so the app has to serve that file. The Worker opens no storage.
- **If that Worker ends,** for example because the browser runs out of memory, its files are lost.
  Reading one fails with `EIO`, and so does every call that adds something, until the page starts a
  new runtime. Contents that were still in the shared memory can be read. The runtime's `onError` hears
  of it.
- **Nothing is saved.** `sync()` and `fsync` have nothing to wait for and succeed at once. Each tab
  has files of its own, and a hidden page keeps them.

## Park a hidden page

Mobile browsers freeze or discard hidden pages, and a frozen page cannot close its OPFS handles. So
that another tab can open the workspace meanwhile, a hidden page can park its storage while its
processes stay in memory. `workspaceOwnership.park` picks when:

| `park`             | On `hidden`                                                         |
| ------------------ | ------------------------------------------------------------------- |
| `"auto"` (default) | Parks on engines that freeze hidden pages (iOS, touch-only Android) |
| `"hidden"`         | Parks on every hidden page                                          |
| `"never"`          | Syncs and keeps the workspace                                       |

Every policy also tries to park when the page enters the back/forward cache. A park commits what the
kernel has acknowledged, closes each volume's OPFS handles (`meta` last) and releases the workspace
locks. Filesystem requests that arrive while parked wait, and no background collection starts.
`runtime.filesystem.state.parked` is `true` while the status stays `"ready"`. A parked runtime holds
no lock, so another owner can open the workspace.

A runtime with several workspaces parks all of them or none. A busy workspace parks later: the
kernel keeps trying while the page stays hidden, and programs keep running meanwhile. One attempt
holds filesystem requests for at most 1.5 seconds before it lets them through again. A park waits for
a workspace mount under way, even one waiting for another owner's lock, and a workspace mount
requested while parked waits until storage is back. Unmounting a workspace during a park or a return
does not affect the others. The kernel stops trying when the page becomes visible, when the runtime
is disposed or loses its workspaces, or when there is nothing it can park. One workspace whose
storage failed stops the park for all of them, including a detached one still in use. Closing the
handles takes tens of milliseconds each in Firefox, so a workspace with many open files parks more
slowly there.

A full disk does not stop a park. The page tries to save once more and then gives its storage up, so
that another owner never waits for room. What could not be saved stays in the page's memory, and is saved
when the page has its storage back. It is lost when another owner has written to the workspace by then,
or when the page ends first. The next page in the same tab is told of that.

When the page becomes visible again, the kernel takes each lock back without waiting and reopens
the volume. It resumes in place, waiting requests included, only when nobody has written the
workspace since the park. Otherwise the runtime has lost its workspaces: pending and later calls
reject with `OWNER_LOST`, the status becomes `"failed"`, and `filesystem.onOwnershipLost` receives
an `OwnerLoss` with one of these reasons:

| `reason`         | Meaning                                                                                                                   |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `"superseded"`   | Another owner holds the lock, removed the workspace, or wrote it while this page was parked.                              |
| `"storage-lost"` | The volume's storage is gone or was replaced, such as after the site's data was cleared.                                  |
| `"fault"`        | The kernel Worker failed, a storage I/O Worker failed after startup, or a volume could not let go of its storage cleanly. |

Storage lost while the runtime is still starting is reported the same way: `ownershipLost` is `true`
and `onOwnershipLost` has run with `"storage-lost"` before `ready()` rejects with the same error. A
kernel Worker that fails during startup reports `"fault"`. A damaged volume, a busy workspace, a
storage handoff that runs out or a storage I/O Worker that fails during startup only rejects
`ready()`. Set `onOwnershipLost` right after `createRuntime()`: it runs once, and a listener set
after the loss is not called.

After `"superseded"` or `"fault"`, dispose the runtime and create a new one to boot from what is
stored. After `"storage-lost"`, reload the page first: once the site's data was cleared, Chromium
gives new Workers other Web Locks than the page has, so a runtime created in the same page can fail
to start. A reader that only looked
does not count as a writer, so a parked page whose workspace another tab only read resumes. Each
owner writes a random 16-byte open-intent token into `meta` before its first change, and a parked
page compares that token on return.

```ts
const runtime = createRuntime({
  filesystem: { storage: "opfs", name: "project" },
  workspaceOwnership: { park: "hidden" },
})
runtime.filesystem.onOwnershipLost = ({ reason }) => showReloadBanner(reason)
```

A page hidden while its filesystem is still opening abandons the startup when its policy parks,
and so does a page that is already hidden when the runtime starts: `ready()` rejects with an error
saying the page was hidden while the filesystem was opening.

Disposing a parked runtime completes without taking its storage back. Waiting requests fail with
`ECANCELED`, and the workspace keeps what the park committed. Writes the kernel applied in memory
while parked, which no sync made durable, are dropped, as a crash after the park would drop them.
When disposal begins during a reattach, it waits until the storage is back, which takes a moment, and
saves what was written since. If another owner has written to the workspace meanwhile, the storage
does not come back, and the runtime ends as a parked one does.

## Workspace presence

Tabs that open the same workspace can share it through presence instead of failing
`WORKSPACE_BUSY` or waiting in line. One page leads: its runtime owns the workspace. The others
follow and start nothing until the leader goes. Join with the function that starts this page's
runtime:

```ts
import { createRuntime } from "@waffle-os/runtime"
import { joinWorkspace } from "@waffle-os/runtime/workspaces"

const presence = joinWorkspace("notes", {
  async start({ signal, onStartupStage }) {
    const runtime = createRuntime({
      filesystem: { storage: "opfs", name: "notes" },
      workspaceOwnership: { onBusy: "wait", signal },
      onStartupStage,
    })
    try {
      await runtime.filesystem.ready()
    } catch (error) {
      await runtime.dispose()
      throw error
    }
    return runtime
  },
})
presence.onChange = (state) => render(state)
```

Pass `signal` and `onStartupStage` through: presence aborts a start another page made moot, and
learns from the startup stages when the runtime holds the workspace. A start that fails disposes
what it created before it rejects. Every page passes the same workspace name to `joinWorkspace`.

`presence.state.role` is one of:

| `role`       | Meaning                                                                                                                                                                    |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `"joining"`  | Asking whether another page leads. Ends at once if no page holds the workspace, after 1 second on its first start here, else within 250 ms. `wait: "old-page"`: see below. |
| `"starting"` | Nobody leads and the page is visible, so its runtime is starting. `wait: "suspended-leader"` after 5 seconds on storage another page holds in silence.                     |
| `"follower"` | Another page leads (`leaderId`). `wait: "leader"` while that runtime starts, `wait: "other-version"` when it runs another version of Waffle.                               |
| `"leader"`   | This page's runtime holds the workspace. `presence.lease.signal` aborts when it parks, loses its storage or leaves. `lease.serve` serves followers' views.                 |
| `"parked"`   | This page leads, but its runtime parked its storage while the page is hidden.                                                                                              |
| `"ended"`    | `leave()` ran, a start failed, the runtime hit a `fault` or lost its storage, or the app disposed it. `state.error` holds a failure.                                       |

While `role` is `"starting"`, `wait: "retirement"` means this page is waiting for a previous
runtime to release it. Presence calls `start` only once the page is free. If cleanup leaves
the page unavailable, presence ends with the error. Hiding the page, following another leader
or leaving cancels the wait.

A hidden page never starts a runtime; it waits until shown. When the leader page closes or crashes,
the first visible follower starts its own runtime, which boots from what is stored. The leader's
running processes are gone. A leader that parks lets a visible follower take over the same way,
and if nobody did, it resumes in place when shown. A leader whose runtime is `superseded` disposes
that runtime and joins again, following whoever replaced it.

When the site's data is cleared while pages are open, presence ends with an `OWNER_LOST` error that
asks for a reload on every page that finds its storage gone or knows that it was open before the
clear. That includes a page whose runtime was still waiting for the storage, if the clear also gave
the site a new OPFS root, as in Chromium and, if the site had files, in WebKit. In Chromium it
includes one that was just opening the storage too. The
same holds for a runtime without presence: a disk it mounts after such a clear fails with
`OWNER_LOST`. Calling `joinWorkspace` again in such a page ends the same way. Show a reload button
when `presence.state.error` has that code. An old page that never ran the workspace may not know. It
can start on the new storage, or its start fails with that error. A page opened after the clear starts
once the old pages have let go. In rare cases it asks for a reload it does not need, when an old page
was busy during the clear. In Chromium, a page opened
after the clear waits in `"joining"` with `wait: "old-page"` while a page from before it still holds
the workspace's files, since the browser deletes every file written since the clear when that page
closes them. Ask the user to close the site's other tabs. The new page starts on empty storage once
the old page has been silent for 5 seconds.

The first start of a workspace in a browser, or after a clear, listens for 1 second first. Presence
remembers in `localStorage`, under `waffle-presence-led:<workspace>`, that a page led the workspace,
and clearing the site's data removes that too. That second is enough to hear an old page whose scripts
run in tasks shorter than half a second. An old page that is frozen, or busier than that, is not
heard: the new page leads, and the browser deletes its files when the old page closes or comes back.
The new page then reports `"storage-lost"`, at its next save at the latest. The same happens when the
old page leads another workspace, since only pages of one workspace hear each other: after a clear,
close or reload every old tab of the site.

A page that a desktop browser froze, or that WebKit suspended, keeps the workspace lock its Worker
holds without answering anyone. A page that starts meanwhile reports `wait: "suspended-leader"`
and keeps waiting. If the frozen page comes back, it announces itself and the waiting page follows
it. If it closes, the waiting page leads.

A start that fails ends presence with its error, even if the page was hidden for a while during it.
Only a start that a parking page gives up because it hid joins again, and starts once shown. If
the browser keeps refusing the leader's lock, presence ends with an `EIO` error.

`await presence.leave()` disposes this page's runtime, if it started one, waits for any start still
under way, and then lets a follower take over.

### Mirror the leader's terminals

A follower can watch and type into the leader's terminals. The leader shares each terminal once
with `shareTerminal` and attaches its own UI to `local`. On each new lease it serves its followers:

```ts
import { joinWorkspace, shareTerminal } from "@waffle-os/runtime/workspaces"

const shell = shareTerminal(boot.console, { title: "console" })
terminalUi.attach(shell.local)

presence.onChange = () => {
  presence.lease?.serve(() => ({ terminals: [{ terminal: shell, writable: true }] }))
  presence.lease?.publish({ windows: openWindows() })
  if (presence.view) showFollowerTerminals(presence.view)
}
```

A follower's `presence.view` lists the leader's terminals in `terminals` and reports changes to
`onTerminalsChange`. Each `RemoteTerminal` has the shape a terminal UI attaches to. Its `output`
starts with `ESC c` and the recent scrollback, then continues live. The view attaches while the
leader's runtime is ready and the follower page is visible. It ends when the leader parks, loses its
workspace, leaves or closes, and when the follower hides. The view keeps its object and attaches
again with a fresh reset once the leader is back and the page is shown. A lease's views end with the
lease. Call `serve` again on the new lease after the leader resumes from a park. See
[runtime views](guides/runtime-views.md) for flow control and the size policy.

## Where the files are

A site's volumes are in the OPFS directory `waffle-disks-<suffix>`, one directory per workspace, and
the two catalog slots are in `waffle-workspace-catalog-<suffix>`. The suffix is random. The first
page that needs storage chooses it, and every page finds it by listing the OPFS root. Storage made
by an earlier Waffle has no suffix and stays where it is, until a clear. Error details name the full
path, such as `waffle-disks-<suffix>/<workspace>/meta`.

Once the site's data is cleared there is nothing to find, so the next page chooses a new suffix and
opens no path that was used before the clear. In Chromium, a sync access handle that was open during
a clear of the site's files can leave its path locked until the browser restarts, even after every
page has closed. No later file has that path.

Once there is storage with a suffix, every page of this version uses only that. If the site goes back
to an earlier Waffle, or a page still runs one, that page saves under the names without a suffix, and
its work is hidden once the site updates again. The files stay until the site's data is cleared. So
does a directory with a suffix that a page left behind with files in it. See
[ADR 011](adr/011-opfs-workspaces.md#storage-root).

## Storage cleared under a live runtime

Clearing the site's data deletes a workspace's OPFS files while its runtime still holds them open.
So that a checkpoint never reports success for writes that went to deleted files, the OPFS I/O
worker checks at each checkpoint (every `sync()`, durable write and background commit) that
`meta` is still the file it holds open. It runs the same check before it opens, creates or removes
a file in the volume directory, and when a request fails.

The check reads `meta` through the handle the volume opened it with. Chromium, Firefox and WebKit
locate a file handle by its path, so that read fails with `NotFoundError` once nothing is at the
path, and otherwise reads whatever file is there now. Firefox and WebKit also close the volume's
sync handles when they clear the site's data, and a `meta` handle the browser closed counts as gone
storage at once. The worker keeps every byte `meta` holds in
memory, as it read it at open and wrote it since, and the file is the volume's own only while it
holds exactly those bytes. A `meta` removed and created again, restored from a backup, or left
empty therefore counts as another file, even though `isSameEntry` compares paths and calls it the
same entry.

When `meta` is gone or is another file, the checkpoint fails before it writes, and nothing is
written, created or removed under the path. Pending and later calls reject with `OWNER_LOST`, the
status becomes `"failed"`, and `filesystem.onOwnershipLost` receives `{ reason: "storage-lost" }`.
A volume opened through `workspaces.open()` rejects every later call with the same `OWNER_LOST`
error. The volume stops its OPFS I/O Worker, whose exit frees its handles, and releases the workspace
lock. Writes since the last
checkpoint are lost. Reload the page and create a new runtime, which formats a fresh workspace.

A page that writes nothing reaches no checkpoint, so a runtime with a persistent root also checks its
storage each time the window gets the focus, as it does when the user comes back from the browser's
settings, its site information or the developer tools. It also keeps an empty IndexedDB database open,
because browsers close its connection within milliseconds of a clear. A page without `indexedDB` has no
such early sign. While idle, it notices the clear only with its next save or when its window is used
again, and Firefox does not finish the clear before that.

Page script cannot remove a live volume: Chromium, Firefox and WebKit refuse to remove a directory
while a sync handle is open below it, with `NoModificationAllowedError`. Clear site data can. A
Chromium profile on disk keeps the deleted files open, and writes and flushes through the old
handles still succeed. The check at the next checkpoint, or at the next file the volume opens,
reports `storage-lost`. In an off-the-record Chromium profile, writes through the old handles fail
with `InvalidStateError`, and the failed write reports `storage-lost`. The check runs on every
engine. Tests clear the site under open pages in all three engines with a `Clear-Site-Data` response
header, and in Chromium also the way the developer tools do. Nothing automates the clearing dialogs
of Firefox and Safari, so those are untested.

After Chromium clears every storage type, a create, sync handle open or removal through an old
handle can leave OPFS unusable across tabs. Later calls can fail with `InvalidStateError` even
after a reload. A volume checks its storage before these calls and before each retry while waiting
for another handle. The open stops if `meta` disappears. Before retrying a removal, `workspaces.remove`
and `eraseCorrupt` look up the directory from a fresh OPFS root. A missing volume counts as removed.
Pages from before and after such a clear do not see each other's Web Locks, so a new page can make a
volume while an old one erases a damaged volume of the same name. `eraseCorrupt` therefore notes the
OPFS root before it takes the workspace lock, and compares it at every catalog read and before every
attempt to delete. If the site has another root by then, it deletes nothing and fails with
`OWNER_LOST`. If a catalog slot disappears while a writer waits for it, the write fails with
`OWNER_LOST`.

In Chromium 159 with a profile on disk, even a listing through a pre-clear root or closing an old
sync handle can delete files saved **after** the clear. A clear can overtake an operation already
in progress. Close the site's tabs before clearing data. A page that loses its files this way can't
close its volume either. Its `dispose()` waits for `shutdownTimeoutMs`, rejects with `OWNER_LOST`
and lets the next page have the volume.

When the initial root listing fails with `InvalidStateError`, Waffle compares root handles without
listing again. If they match, the open reports `STORAGE_RESTART_REQUIRED`, including through the
workspace catalog. If the root changed or Waffle cannot compare the handles, retry the open from
a fresh page. A second clear can repair the browser's storage but erases new work too.
See [troubleshooting](troubleshooting.md#vfserror-with-code-storage_restart_required).

Firefox does not finish a clear while a Worker of the site waits for a file to open, and that open
never returns. Until the Worker stops, pages cannot reach the site's OPFS. A check that finds the
`meta` handle closed does not wait for the volume's other requests, so the page that blocks the
clear lets go once its window gets the focus or another tab asks who leads. A page that is parking
checks every second while it waits for a commit. Reloading or closing the page also ends it.

Chromium also splits Web Locks when it clears every storage type: code that ran before the clear
and Workers started after it see different locks. A runtime the same page creates after such a
clear cannot see its own Workers' lifetime locks and fails at startup as if its kernel Worker had
exited. Reload the page instead; a reloaded page sees one set of locks.

## Open elsewhere

`list({ liveness: true })` and `inspect(id, { liveness: true })` add `openElsewhere` to each entry:
whether another owner holds the workspace's lock right now, such as a runtime in another tab or this
page's own runtime. Sessions and exports the same workspaces API object holds do not count. Waffle
reads this with `navigator.locks.query()`, and in Chromium a query evicts every page of the origin
that holds a Web Lock from the back/forward cache. That is why a plain `list()` or `inspect()` never
queries them, and an empty catalog or a missing id never queries even when asked. A plain read takes
the catalog's own lock only when the catalog looks damaged, to read it once more. A denied query
fails with `EACCES`, any other failure with `EIO`. The answer is a snapshot for display: the owner
may let go a moment later, and `open()` with its `EBUSY` decides who owns the workspace.

## App metadata

Each catalog row carries `metadata`, a JSON object the app defines, and `metadataVersion`, which
starts at 1 and grows with every write. A landing page reads both from `list()` without mounting
any disk. `create({ name, metadata })` sets the first value and `setMetadata(id, data)` replaces it.
The last write wins; pass `{ ifVersion }` to write only over the version you read, which otherwise
fails `ESTALE`. Waffle stores a copy of values JSON carries exactly, read once from plain objects'
and arrays' own data properties, including JSON parsed in an iframe or worker. `undefined`,
functions, non-finite numbers, `-0`, sparse arrays, getters, symbol keys, class instances and
revoked proxies fail `EINVAL`. More than `MAX_WORKSPACE_METADATA_BYTES`
(4 KiB) of UTF-8 JSON, or nesting deeper than 64 levels, fails `EFBIG`. A write fails `ENOSPC`
when storage is full and `EIO` on other storage failures. Removing the workspace removes its
metadata too. A workspace created before metadata existed reads as `{}` at version 1. Archives
carry the disk, not the catalog row: `import` starts the new workspace at `{}`, so keep any app
data you need separately.

```ts
const info = await workspaces.create({ name: "notes", metadata: { title: "Notes" } })
await workspaces.setMetadata(info.id, { title: "Notes", starred: true }, { ifVersion: 1 })
```

## Mounting catalog workspaces

A diskfs entry in `mounts`, or one passed to `runtime.mounts.mount()`, names a workspace id the
catalog issued. The kernel worker takes the workspace's lock, the same lock `open` and `remove`
take, and reads the OPFS catalog row while holding it. It mounts the existing OPFS volume and never
formats one: only `create` and `import` format storage. A removed id, an id the catalog never
issued, and an id still being created fail with `ENOENT`, so a stale route cannot bring a deleted
workspace back empty. A named root (`filesystem.name`) outside the catalog is formatted on first
use, unless its name is a removed catalog id. A catalog that cannot be read fails the mount with
`EIO`, `STORAGE_UNAVAILABLE` where the browser denies OPFS or Web Locks, or `CORRUPT_DISK` when
both catalog slots are damaged, never `ENOENT`. The page starts its OPFS I/O Worker from the shared
`OpfsIoHost` pool before the catalog is read, so the two load in parallel, and reports Worker loss
or storage unavailability to the kernel.

`runtime.mounts.list()` returns the kernel's mount table. Once the page detects owner loss or a
filesystem worker failure, `list()` throws the same error that mount operations reject with.

```ts
const { id } = await workspaces.create({ name: "project" })
const runtime = createRuntime({ mounts: [{ at: "/", type: "diskfs", workspace: id }] })
await runtime.filesystem.ready()
```

## Archives

The `WAFDA001` archive streams one frame at a time, each frame carrying at most 64 KiB. The exporter
produces the next frame only when the reader pulls, so a slow consumer applies backpressure. The
last frame records entry counts, byte totals and a SHA-256 digest, which import checks. Import checks frames
as they arrive, writes into a draft workspace, syncs it, and publishes the catalog record only
after that sync. A failed or cancelled import deletes the draft.

Both directions take `limits` (`maxEntries`, `maxLogicalBytes`, `maxStoredBytes`). The defaults
are 1,000,000 entries and 1 TiB each for logical and stored bytes. Both take an `AbortSignal`.
