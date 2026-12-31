# Storage ownership and lifecycle

## Before you upgrade

This version can't read workspaces that 0.0.169 to 0.0.212 saved in OPFS. A start under the name of
one fails with `UNSUPPORTED_FORMAT` and leaves it as it is. OPFS workspaces of versions before
0.0.169, and all IndexedDB workspaces, are
[not found](reference/compatibility.md#workspaces-that-are-not-found), so a start under the name of
one makes an empty workspace. [Copy the files out with the old version](reference/compatibility.md#move-an-existing-workspace),
and keep the original until you have compared the restored files.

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
| `list()`, `inspect(id)`    | Read the catalog only.                                                                            |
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
| No record, and only the first four saves of a volume   | Begins anew and tells the page that saved changes were lost     |
| No record, and any save after the first four           | Fails with `CORRUPT_DISK`, and changes nothing                  |
| A damaged record, and no whole one                     | Fails with `CORRUPT_DISK`, and changes nothing                  |
| A record that the device can't read, and no whole one  | Fails with `EIO`, and changes nothing                           |

When one record is whole, the start goes on with it. If a save was stopped while it wrote the other one,
the part that is left still says how many saves there were, so the page is told when some are missing.
Whatever the device can't read, a record or anything else, may be there the next time, so it never counts
as damage. The start goes on without it when the rest leads to a whole volume, and otherwise fails with
`EIO`. When only contents of the last save are wrong, it goes on too: reading them fails with `EIO`, and
the page is told that changes may be missing.

After a power cut, only a later save or the newer record can tell that a save is missing. When the device
can't read a place where that could be, the start looks a few more times. Then it goes on, and tells the
page that changes may be missing. Later starts stop reporting that uncertainty once the unreadable record
is replaced or the log entry is cleared. When both records are readable and no commit was skipped, even
an idle page can clear an unreadable log entry.

Even part of a log entry can prove that the previous save reached the disk. When a start skips that entry,
the next writer records the previous save in both root records and flushes them before clearing the entry.
If a root record was unreadable at startup, the writer checks it again before clearing the log.
When startup skips an entry and cannot read some of the preceding save's contents, it warns the page
that changes may be missing. The warning gives the time before that save. The files keep their names,
and reading a block that remains unreadable returns `EIO`.

When the device gives such a record only at the first save, and it is newer than the one that the start went
by, that save writes nothing over it, and the runtime loses the workspace with `OWNER_LOST`, as when another
owner has written to it. The next start reads both records.

A start can't always tell whether the last save ever reached the disk, so it writes that one again before
`fsync` confirms anything. When the device doesn't give a part of its contents in three looks, the rest is
saved, reading that part fails with `EIO`, and the page is told, if it wasn't at the start, that changes
may be missing.

So a power cut never leaves a new site that can't start, and a volume that was saved more often than that
is never begun anew. When only its records are gone, the contents of its files are still in there, but a
rescue needs a whole record too, so there is no call yet that gets them out.

The runtime reports a loss it finds at startup through `onError`. The warning gives the time before the
first change it found missing or in doubt. A `since` value of `0` means there is no known earlier save.
Other files can still be intact. Startup checks the contents of the last commit it reads from the log.
If it skips that commit, it also checks the one before it. Damage to older contents may surface only
when a file is read.

The message begins with "the disk has lost" or "the disk may have lost". In a
[joined workspace](#workspace-presence) only the leader's runtime reports it.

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
Holding the lock, it opens the volume the way a start does, without writing to it, and deletes the
volume's file only if that open fails `CORRUPT_DISK`:

| What it finds                                                     | What it does                                |
| ----------------------------------------------------------------- | ------------------------------------------- |
| Damage in the volume's records, or in names that a start needs    | Deletes the volume                          |
| A volume that opens                                               | Fails `EINVAL`                              |
| A volume of a newer build, or a file that is no volume            | Fails `UNSUPPORTED_FORMAT`                  |
| Only a workspace that 0.0.169 to 0.0.212 saved                    | Fails `UNSUPPORTED_FORMAT`                  |
| A read that fails, even when the volume is damaged too            | Fails `EIO`                                 |
| A file that a closing page still holds after 20 seconds           | Fails `STORAGE_HANDOFF_TIMEOUT`             |
| Storage that the browser denies                                   | Fails `STORAGE_UNAVAILABLE`                 |
| Another OPFS root than before it took the lock                    | Fails `OWNER_LOST`, and needs a page reload |
| No volume of that name                                            | Resolves                                    |

Only the first row deletes anything. A start needs the home folder, `/work` and the folders
that your programs go into. Damage elsewhere, such as in `/etc`, in `/tmp` or in one file's contents, doesn't
stop a start and isn't a reason to erase. To know your programs, the call loads the same list of them as a
start, and rejects when it can't. A page without Workers, Web Locks or OPFS gets `ENOTSUP`.

The call starts a disk Worker for as long as it takes. If your app passes `files` or `workers.disk`
to `createRuntime()`, pass the same here: `workspaces.eraseCorrupt(name, { files, workers })`.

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
slow disk can take longer in all. The page hears of finished calls at most every 100 ms, and allows for
that. So a stuck kernel can be stopped somewhat later than the limit, and later still if the page itself
was paused. Waits on guest code, such as an open filesystem section, never count. A kernel the page
hears nothing from for that long, or one that cannot be sent that first request, is stopped, which
releases its workspace locks, and `dispose()` rejects saying writes it had not synced may be lost. A
single storage call that takes longer than the limit can cause that too: the page cannot tell a slow
call from a stuck one. Raise the limit for such a disk. It takes a number of milliseconds from 0 to
2,147,483,647, the longest delay a timer honors; anything else, `null` included, fails `EINVAL`.

Storage calls that disposal does not wait for must not hide a stuck volume for ever. So once disposal
begins, the filesystem of every runtime view is revoked, and a volume whose background save failed
retries it once more. A volume with unsaved writes starts saving at once, without the usual short
delay. Neither waits for other volumes. Then every volume's final sync runs at once and saves what is
left, or `dispose()` reports it. So a stuck disk does not keep a file that was just written to
another volume from being saved.

After a volume's final commit, its OPFS handles go with its I/O Worker. The page stops that Worker
and releases the workspace lock only once the Worker's exit is proven. Firefox can finish freeing
the handles a moment later, so the next owner's opens and removals wait for them within the handoff
budget. Closing the handles one by one would cost Firefox a storage round trip for each.

If `dispose()` cannot confirm the final save, it rejects with an error whose `code` is
`OWNER_LOST`. If several steps fail, it rejects with an `AggregateError` instead, which has no
`code` itself and lists the error of each step in `errors`. Look in both places:

```ts
const failure = await runtime.dispose().then(
  () => undefined,
  (error) => error,
);
const errors = failure instanceof AggregateError ? failure.errors : [failure];
if (errors.some((error) => error?.code === "OWNER_LOST"))
  console.error("Changes since the last save may be lost.");
```

The message of an `OWNER_LOST` error names the workspace and says where shutdown stopped. A write
can reach disk even if the page never gets confirmation. To learn of a failure sooner, call
`sync()` on a root or file, or `filesystem.sync()`. Once the workspace is lost,
`dispose()` resolves, although changes that weren't saved are gone: the loss has told the page of that.

A Worker can stop in the middle of a change to the shared files, for example when a program
that computes without end is stopped at the wrong moment. `dispose()` gives such a Worker about
three seconds. Then it ends all Workers and waits until the browser confirms that this one is
gone, which can take Chromium two seconds. After that the page undoes the unfinished change and
saves. This wait ends after about five seconds, or sooner if `filesystem.shutdownTimeoutMs` is
shorter than four. Without the browser's word nothing is saved. Changes since the last completed
save are lost then, and the page has to be reloaded before it opens the workspace again.

`dispose()` rejects after such a stop even if everything was saved, because it could not end the
programs in the usual way. So a rejection alone does not mean that changes are lost.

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
limit, 512 MiB or what `filesystemBudget.tmpfsBytes` says, and `f_bfree` and `f_bavail` are what is left of it.

The browser's answer is an estimate, and other storage of the site counts too. So a write or a sync can
fail with `ENOSPC` before `f_bavail` is 0, and the counts are smaller after that.

## When storage is full

Changes are saved 40 ms after the last one, and at the latest 5 seconds after the first. `sync()`,
`fsync` and writes to a file opened with `O_SYNC` don't wait for that. The browser can refuse to save
them, because the site's quota is used up or because the device itself is full. Nothing that programs
wrote is lost then. It stays in memory, and the runtime tries again:

- Reads return the new data.
- Every `sync()` and `fsync` tries once more. Until one succeeds they fail with the cause, `ENOSPC` when
  there is no room. WebKit doesn't say that a device is full, and there the cause is `EIO`.
- A call that adds something fails with the same cause: a write, a new file, or a truncate that makes a
  file longer. Deleting, shortening and `chmod` still work. So does renaming, as long as the tables in
  memory have room for one more name.
- Those tables can fill up when programs go on changing names for a long time, after some thousand
  changes. Then every call on a file whose directory isn't in memory fails with `ENOMEM`, also a delete,
  until the disk takes a save.
- After a program has deleted or shortened something, the next try comes 40 ms later, whatever the error
  was. When that takes long and does not help, the pause before the next one is nine times as long as the
  try.
- When programs change nothing, the runtime tries again after a second, then less and less often, up to
  every 30 seconds. So the data is also saved when room comes from elsewhere.
- What programs change meanwhile stays in the memory of the tab, and grows with each change until the disk
  takes a save.
- `dispose()` goes on trying until shortly before `filesystem.shutdownTimeoutMs` is over, or until the page is
  hidden or left and gives the volume to others. The last second of that time, or the last quarter of a
  limit below four seconds, is for closing the volume. If IndexedDB has been silent since startup,
  `dispose()` can spend most of the limit waiting for the site's sign (9 seconds by default).
  It also stops as soon as it hears that the site's
  data was cleared. Then it reports that it could not save everything. What is left is gone, and the next
  page isn't told of it. When the tab closes before `dispose()` is done, the rest is gone too, but then
  [the next page is told](#when-a-page-is-closed-before-everything-is-saved).

A page finds out by calling `runtime.filesystem.sync()` after work that must not get lost. When that
fails, keep the page open, and tell the person that their last changes are only in this tab until there
is room. They can delete files of the site, or make room on the device. When a later `sync()` returns,
everything is saved.

A volume keeps a few MiB of its file back, so that a deletion can be saved when the quota has nothing
left. That isn't enough on a device that is full itself. A browser lets a file get longer there, but gives
it a place on the device only when something is written, and the few blocks that a deletion needs would
be refused. So every volume that programs write to takes about 20 MiB more on the device: 16 MiB, and the
few that were only kept back before. The runtime writes zeros there, once and in short pieces. It begins
after a program's first save, goes on only while nothing has been saved for a second, and stops while the
page is hidden. No save waits for all of it, and a volume that is only read writes nothing. 16 MiB is as
much as the runtime usually keeps in memory of its files, so a deletion can be saved also when all of that
has changed and waits.

What an earlier page left in `/tmp` makes room on a full device too, already for the first save of a page.
Only a write shows whether the device has room. So while such files are left, and fewer blocks are known to
be there than that save needs, it writes zeros to the missing ones before anything else.

When the tab closes before all of it is written, the next one goes on after its own first save. Until it
is complete, and also when the quota or the device has no room for it, the volume works without it: on a
full device a deletion may then be saved only once there is room again.

The blocks of a deleted file are free after the save and four more flushes. Until then a power cut could
bring the file back. When programs need these blocks, they wait for the flushes. When more blocks wait
than are free, the runtime makes those flushes as soon as no program is waiting for the disk.

A flush that fails is different. Nobody can tell then what reached the disk, so the runtime does not
try again. Every later write and sync on the volume fails until it is mounted again. The next page that
opens the volume sees what is there. When the last changes are missing, it
[says so](#when-a-page-is-closed-before-everything-is-saved).

In Firefox before 163, a site can't open its files for writing any more once its page was left while the
whole device was full ([bug 2076609](https://bugzilla.mozilla.org/show_bug.cgi?id=2076609)). The files are
still there, and Firefox 163 opens them again.

## When a page is closed before everything is saved

A page that is closed or loaded again saves what has changed, and waits up to a quarter of a second for
it. When the disk needs longer, the last changes can be lost, and that page can't tell anybody any more.
So the next page with the same workspace does. The runtime's `onError` gets an error with the name
`ChangesLostError`:

```ts
import { createRuntime, type ChangesLostError } from "@waffle-os/runtime"

const isLoss = (error: unknown): error is ChangesLostError =>
  error instanceof Error && error.name === "ChangesLostError"

const runtime = createRuntime({
  filesystem: { storage: "opfs", name: "notes" },
  onError(error) {
    if (!isLoss(error)) return console.error(error)
    const since = error.since === 0 ? "the start" : new Date(error.since).toLocaleTimeString()
    showWarning(`Changes in ${error.workspace} since ${since} were not saved.`)
  },
})
```

| Field       | What it says                                                                                        |
| ----------- | --------------------------------------------------------------------------------------------------- |
| `workspace` | The name of the workspace                                                                           |
| `since`     | Everything that was changed until then is there. `0` when nothing was saved before, or nobody knows |
| `until`     | When the page was closed, or hidden if it ended after that without another word                     |

Both times are in milliseconds since 1970. One page is told, once. In a [joined workspace](#workspace-presence)
that is the leader. A page that has the workspace already hears it too: a hidden tab with a full disk can
[give its storage up](#park-a-hidden-page) with changes that are only in its memory, and be closed later.
Nobody is told before the old page is gone. Chromium may keep it for a person who goes back, together with
its unsaved changes. When the next page with the same workspace finds that some of them are missing on the
disk, it asks for a lock that the old page has. Chromium can end the kept page because of that. The changes
are lost then, and the next page is told.

A page with unsaved changes leaves a note in `localStorage` when it is closed, and when it is hidden and
[gives its storage up](#park-a-hidden-page). The key begins with `waffle-unsaved:`. The page writes the note right
after it has asked for its last save, because the browser can end it in the middle of that. If the save ends while
the page is still there, the page takes the note away. Otherwise the note stays until the next page looks. A page
that loses its workspace during that save leaves its note too, unless its app has heard of that loss already. The
next page compares the note with what was on the disk when it opened the workspace, so a save that ended after the
old page is no loss. Neither is what was only in `/tmp`, which every start empties. The next page usually looks for
notes about a second after its start, so that nothing else waits for `localStorage`. It looks earlier when it gives
its storage up, is left or ends before that.

If a page closes during `dispose()`, the browser can end it before the app hears that the disk failed.
The note stays in that case. If the app does receive the error from `dispose()`, the next page may report
the same loss again.

In one rare case the error names changes that are there after all. A page is left while the browser is still opening
its storage again, and a program changes something after the note. The save comes through all the same, and the
browser ends the page before it can take the note away.

Nobody is told:

- of what a program still changes after its page has written its last note
- when a page's last flush fails for good and another page saves changes before the first page writes its last note
- when the page crashes, or the browser ends it while it is hidden and has kept its storage
- when the browser ends the page before its first note is in `localStorage`. Until then the page has to hear that it
  is left or hidden, ask for its last save and look what is unsaved. Measured in Chromium, on a site with little in
  `localStorage`: 5 to 28 ms after a next page on another site had begun, and 57 to 105 ms in a page that ran tasks
  of 50 ms. There is no upper limit: it takes longer with longer tasks, and when a page is left in its first second
  and the site has much in `localStorage`, which the page reads first then
- when the browser gives the page no `localStorage`, or that is full, or the app clears it
- when Firefox itself ends within some seconds after the page, because it writes `localStorage` to the
  disk later

To be sure that something is saved, wait for `runtime.filesystem.sync()`.

## Without storage

With `storage: "memory"`, all files of a runtime are in the page's memory and end with it.

- **Limit.** All files together can have 512 MiB, or what `filesystemBudget.tmpfsBytes` says. Those of
  [mounts](vfs.md#mounts) in memory, such as `/run`, are among them. Each file takes whole pages of
  4 KiB. In `/` the number of files has no limit of its own.
- **At the limit,** a call that adds a page fails with `ENOSPC`. Reading, deleting, shortening and
  replacing bytes that are there still work, and what is deleted makes room again. When the browser has
  no more memory to give, a call that only replaces bytes fails too.
- **Memory** is taken as files grow, in parts of 1 MiB, and given back when they go. A page with few
  small files keeps them in the shared memory that it has anyway. For more, it starts the disk
  Worker from the same file as for saved volumes ([which file that is](guides/bundlers.md#without-vite)). The Worker opens no storage. In
  Node and Bun it is one more thread, and the file is the package's own.
- **If the Worker can't start,** for example because its script doesn't load, nothing is lost. Files
  then have only the room of the shared memory, 16 MiB, and calls that need more fail with `ENOSPC`.
  The runtime's `onError` hears why. As long as files need the Worker, the page tries again after a
  pause, which grows from a quarter of a second to 10 seconds. Of these tries `onError` hears once for
  each longest pause.
- **If that Worker ends,** for example because the browser runs out of memory, its files are lost.
  Reading one fails with `EIO`, and so does every call that adds something, until the page starts a
  new runtime. Contents that were still in the shared memory can be read. The runtime's `onError` hears
  of it.
- **Nothing is saved.** `sync()` and `fsync` have nothing to wait for and succeed at once. After the
  loss of the Worker they fail with `EIO`. Each tab has files of its own, and a hidden page keeps them.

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

What a program changes during the park's last save goes into a second one, if the first succeeded and
took less than 125 ms. That time only decides whether the second save starts. The second has no limit of
its own, and another owner waits until it is done. There is never a third. A `sync` that a program asks
for during the first save is answered when the second one succeeds, but does not start one by itself.
Without a second save it waits until the page has its storage back.

A full disk does not stop a park. The page tries to save once more and then gives its storage up, so
that another owner never waits for room. What could not be saved stays in the page's memory, and so can
what a program changes once the last of these saves has begun. It is saved when the page has its storage
back. It is lost when another owner has written to the workspace by then, or when the page ends first.
`dispose()` and `presence.leave()` say so. After a page that is simply closed or loaded again,
[the next page is told](#when-a-page-is-closed-before-everything-is-saved).

A page that is left waits up to 250 ms for its last save. Chromium may then freeze the page to keep it for a
person who goes back, and it stops the page's Workers in the middle of whatever they do. If the save isn't
done by then, the page gives the rest of it up: the disk Worker closes the file before its next write, and
the workspace stays as it was before that save. Before it is frozen, the page waits up to 50 ms until its lock is
free, because a frozen page would keep it from a tab that waits for the workspace.

One write that takes longer than that can't be cut off, so the page is frozen while it still has its lock. It
says so with another lock, and whoever waits for the workspace asks for that one every 3 seconds. Chromium then
ends the frozen page. That goes for a runtime that waits with `onBusy: "wait"`, for a tab that is still starting,
and for a tab that [follows the leader](#workspace-presence) as long as somebody looks at it. What the frozen page
had not saved is lost, and the `onError` of the next owner
[says so](#when-a-page-is-closed-before-everything-is-saved).

Whoever waits this way ends no page that is still at its last save, because such a page doesn't have that lock yet.
A tab or a runtime that starts at that very moment still can, if the page was left for another site. It asks whether
somebody has the workspace, and Chromium ends the page for that. What the page had not saved by then is lost. The
next owner hears it in the same way if the page had [written its note](#when-a-page-is-closed-before-everything-is-saved)
by then.

What was saved before the page was left stays. The page has the rest in its memory, and saves it when somebody
goes back. Nothing says how long that is possible. A next page with the same workspace checks whether changes of
the old one are missing on the disk. If they are, Chromium can end the old page, and
[the next page is told](#when-a-page-is-closed-before-everything-is-saved) what is lost. If the old page is still
there, but another owner has written to the workspace meanwhile, it can't save its changes any more, and its
calls reject with `OWNER_LOST`.

Chromium can also freeze a tab that is only in the background. Such a tab keeps its storage and its lock. A
save that is under way ends in the same way, and no `sync` is answered while the tab is frozen. When the
browser lets the tab go on, the disk Worker opens the file again and saves the changes. If the tab is closed
instead, the next owner finds the workspace as it was before that save.

Without this, Chromium up to version 160 can end the whole process of a page that was frozen during a save, and with
it the page that was opened next. One late write could also reach the file after another owner has it.

A page that becomes visible while the park still saves keeps its storage. One that hides again before
it has its storage back stops asking for it, so another tab can have it.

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

Programs go on. They can read what is still in memory, and whatever needs the storage fails with `EIO`.
Name lookups with `runtime.network()` go on too.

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
and so does a page that is already hidden when the runtime starts. A page that enters the
back/forward cache meanwhile abandons it under every policy. `ready()` then rejects with an error
saying the page was hidden while the filesystem was opening.

Disposing a parked runtime completes without taking its storage back. Waiting requests fail with
`ECANCELED`, and the workspace keeps what the park committed. Writes the kernel applied in memory
while parked, which no sync made durable, are dropped, as a crash after the park would drop them, and
`dispose()` rejects saying that not all files were saved.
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

| `role`       | Meaning                                                                                                                                                    |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `"joining"`  | Asking whether another page leads. Ends at once if no page holds the workspace, else within 250 ms.                                                        |
| `"starting"` | Nobody leads and the page is visible, so its runtime is starting. `wait: "suspended-leader"` after 5 seconds on storage another page holds in silence.     |
| `"follower"` | Another page leads (`leaderId`). `wait: "leader"` while that runtime starts, `wait: "other-version"` when it runs another version of Waffle.               |
| `"leader"`   | This page's runtime holds the workspace. `presence.lease.signal` aborts when it parks, loses its storage or leaves. `lease.serve` serves followers' views. |
| `"parked"`   | This page leads, but its runtime parked its storage while the page is hidden.                                                                              |
| `"ended"`    | `leave()` ran, a start failed, the runtime hit a `fault` or lost its storage, or the app disposed it. `state.error` holds a failure.                       |

While `role` is `"starting"`, `wait: "retirement"` means this page is waiting for a previous
runtime to release it. Presence calls `start` only once the page is free. Hiding the page, following
another leader or leaving cancels the wait.

A hidden page never starts a runtime; it waits until shown. When the leader page closes or crashes,
the first visible follower starts its own runtime, which boots from what is stored. The leader's
running processes are gone. A leader that parks lets a visible follower take over the same way,
and if nobody did, it resumes in place when shown. A leader whose runtime is `superseded` disposes
that runtime and joins again, following whoever replaced it.

When the site's data is cleared while pages are open, the page that leads loses its storage. Its
presence ends with an `OWNER_LOST` error that asks for a reload. Show a reload button when
`presence.state.error` has that code. The pages that followed join again. One of them starts on the
new, empty storage, or its start ends with the same error, because Chromium keeps pages from before a
clear away from the new storage. A page opened after the clear starts at once.

A leader closes its files as soon as it notices the clear. A page that is frozen, or whose main thread
is busy, can't do that. Before version 161, Chromium deletes what a new page has saved when an old
page closes its files later. The new page then reports `"storage-lost"`, at its next save at the
latest. The same happens when the old page has files of its own in OPFS. So close or reload every old
tab of the site after a clear.

A page that a desktop browser froze, or that WebKit suspended, keeps the workspace lock its Worker
holds without answering anyone. A page that starts meanwhile reports `wait: "suspended-leader"`
and keeps waiting. If the frozen page comes back, it announces itself and the waiting page follows
it. If it closes, the waiting page leads.

A start that fails ends presence with its error, even if the page was hidden for a while during it.
Only a start that the page gives up because it hid or was left joins again, and starts once shown.
Calling `joinWorkspace` in a browser without Web Locks throws a `StorageUnavailableError`.

`await presence.leave()` disposes this page's runtime, if it started one, waits for any start still
under way, and then lets a follower take over. If that runtime could not save every file, `leave()` rejects
with `OWNER_LOST`, as `runtime.dispose()` does. The page has left the workspace even then.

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
`onTerminalsChange`. Read `RemoteTerminal.output` as a stream of frames. Each frame applies a
grid before its bytes. On first read or after a gap, the first frame carries emulator state
when the leader's `checkpoint` matches the follower's `terminalFormat` and capture succeeds.
Otherwise `isCut` tells the view to start with a blank screen. While the follower is hidden its
terminals stand still, and once it is shown they go on where they were. They end when the leader
parks, loses its workspace, leaves or closes. Call `serve` again on the new lease after the leader
resumes from a park. See [runtime views](guides/runtime-views.md) for slow tabs and the size policy.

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
settings, its site information or the developer tools. The page and its disk Worker also keep a small
IndexedDB database named `waffle-site-sign` open, because browsers close its connections within milliseconds
of a clear. The Worker looks there once when the page has started, and at least once a second while
something is saved, so it finds out also while the page is busy. A page without `indexedDB` has no such
early sign. While idle, it notices the clear only with its next save or when its window is used again,
and Firefox does not finish the clear before that.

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
sync handle can delete files saved **after** the clear, and so can the end of the Worker that has the
handle. A clear can overtake an operation already in progress. Close the site's tabs before clearing
data. When the page detects a clear, it ends the disk Worker and `dispose()` rejects with
`OWNER_LOST`. If the page misses the clear and the Worker stops responding, `shutdownTimeoutMs`
limits the wait. In that case `OWNER_LOST` means the page could not confirm the last save.

The disk Worker therefore looks at `waffle-site-sign`. At its start it does so while it asks for the site's
folder, before its first lock. With the workspace's lock it compares that folder with the site's, looks
at `waffle-site-sign` again, lists the folder, and looks once more before it asks for the volume's file. A start
that has waited for the workspace, with `onBusy: "wait"` or a reload grace, also looks before it compares
the folder. When another tab still has the file open, a start and `eraseCorrupt` look right before each
new try. `eraseCorrupt` also looks before it closes the damaged file, and again before it removes it. Later
checks look there before they compare the folder again. If `waffle-site-sign` shows a clear, they ask for nothing
more and fail with `OWNER_LOST`. Without IndexedDB, or while that database gives no answer, they go on as if
nothing was cleared. In two short moments a clear can still delete what a new tab has saved, or leave the
site without any working file call, in every tab:

- **Between two file calls of a page that is starting or runs `eraseCorrupt`.** The next call is on its way
  by then, with a handle from before the clear. If that call is the one with which `eraseCorrupt` removes the
  damaged file, it deletes the new tab's files and still reports success.
- **While the Worker compares the folder because `waffle-site-sign` can't tell yet.** That is so in the first 20
  seconds of a new site, because a clear can delete the databases before the files. It is also so while
  the browser hasn't answered the first look at that database, which mostly takes milliseconds. A start
  waits half a second for this answer and then goes on without it. If it had to wait for the workspace or
  for the file, or if an error came, it waits up to a second longer. If the database gives its first answer
  and is silent after that, a start waits for it once, for up to 20 seconds, and then goes on.

A restart of the browser or a second clear brings the file calls back, but no deleted file. Chromium 161
no longer has this fault.

In Chromium 161 a start whose folder is from before a clear can still make a file, and that file stands beside
the new tab's. A start that has opened an empty file therefore looks for a clear once more before it uses the file,
and compares the folder too while `waffle-site-sign` can't tell. After a clear it ends with `OWNER_LOST`. Its
empty file stays, because a new tab may have started to use it. A start that finds several files of a workspace opens
the one that isn't empty. When more than one has data it can't know which is right, so the open and
`eraseCorrupt` fail with `EIO`, name the files and change none of them.
Close the site's tabs, back up the named files outside the site, then move the unwanted ones out of the
OPFS root before reopening the workspace.

Chromium has another fault that 161 still shows. When the site is cleared while a sync handle is open, the
call that closes that handle may never return, and its Worker hears nothing any more. That Worker can keep its
Web Locks even after its page was closed or reloaded. The next page takes the workspace's lock from it after about two
seconds, once the site has no file of that workspace, the old page is gone and the Worker's own file is gone too. `eraseCorrupt` looks at
`waffle-site-sign` before it closes the file, which leaves only a clear between the two. A Worker that gives its file
up, because its page is hidden or left, closes it right after the last save and doesn't look. WebKit stops the
Workers of a page that is left within milliseconds and can keep that page for half an hour. If the file is
still open by then, no other page can open the workspace for that long.

The page and the disk Worker each read `waffle-site-sign`. If a clear interrupts the page's first
read, its next read can find a new sign. The Worker sends its own sign to the page so the page can
detect the change even then. If the signs differ, the page gives the Worker one second to report
the clear before ending it. If the page's connection closes, the page checks that the sign is
missing or changed and checks again a second later. A storage restart that leaves the sign intact
doesn't count as a clear.

A detected clear triggers `onOwnershipLost` with reason `"storage-lost"` or makes `eraseCorrupt`
reject with `OWNER_LOST`. Silence alone doesn't prove a clear. If the erasing Worker stops reporting
progress after the page lets it start, the page ends it after the disk Worker's usual startup limit
and reports `EIO`. It doesn't repeat the deletion.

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

## One workspace for each runtime

A runtime has one saved workspace. It is the root, and `filesystem.name` says which one. Another workspace can't be mounted
beside it: a `diskfs` mount anywhere but at `/` fails with `ENOTSUP`. File systems in memory can be mounted at any
directory, see [Mounts](vfs.md#mounts).

## Archives

The `WAFDA001` archive streams one frame at a time, each frame carrying at most 64 KiB. The exporter
produces the next frame only when the reader pulls, so a slow consumer applies backpressure. The
last frame records entry counts, byte totals and a SHA-256 digest, which import checks. Import checks frames
as they arrive, writes into a draft workspace, syncs it, and publishes the catalog record only
after that sync. A failed or cancelled import deletes the draft.

Both directions take `limits` (`maxEntries`, `maxLogicalBytes`, `maxStoredBytes`). The defaults
are 1,000,000 entries and 1 TiB each for logical and stored bytes. Both take an `AbortSignal`.
