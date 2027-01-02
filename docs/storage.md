# Storage ownership and lifecycle

## Before you upgrade

A runtime has one root. By default it keeps files in memory until you dispose it.
To save files across visits, choose `opfs` and give the workspace a stable name.

This version can't read workspaces that 0.0.169 to 0.0.212 saved in OPFS. A start under the name of
one fails with `UNSUPPORTED_FORMAT` and leaves it as it is. OPFS workspaces of versions before
0.0.169, and all IndexedDB workspaces, are
[not found](reference/compatibility.md#workspaces-that-are-not-found), so a start under the name of
one makes an empty workspace. [Copy the files out with the old version](reference/compatibility.md#move-an-existing-workspace),
and keep the original until you have compared the restored files.

## A runtime's own workspace

```ts
import { createRuntime } from "@waffle-os/runtime"

const runtime = createRuntime({
  filesystem: { storage: "opfs", name: "project", onBusy: "wait" },
})
await runtime.filesystem.ready()
```

The first start creates the volume. Later starts open the same file on this origin.
Keep your own list of names and any project metadata your app needs.
One tab at a time holds the workspace lock. With `onBusy: "wait"`, show that the
app is waiting and let the user cancel with `workspaceOwnership.signal`.
Use [workspace presence](#workspace-presence) if other tabs should follow the one that owns the files.

`ready()` rejects if startup fails. Look at `error.code` and the
[startup stage](runtime-startup.md). Dispose the runtime even after a failed start.

| Code | What to do |
| --- | --- |
| `WORKSPACE_BUSY` | Close the other tab or choose `onBusy: "wait"`. The default is `"error"`. |
| `STORAGE_HANDOFF_TIMEOUT` | The previous owner still has the file open. [Retry after it closes](vfs.md#workspace-leases). |
| `STORAGE_RESTART_REQUIRED` | [Reopen the workspace or restart the browser](troubleshooting.md#vfserror-with-code-storage_restart_required). |
| `CORRUPT_DISK` | Keep the damaged volume if you need its contents. [Erasing it](#erase-a-corrupt-named-root) loses every file. |
| `UNSUPPORTED_FORMAT` | Open the volume with a runtime that understands its format. |
| `STORAGE_UNAVAILABLE` | Check whether the browser allows OPFS and Web Locks. Waffle won't switch to memory on its own. |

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

| The file has                                           | The start                                                   |
| ------------------------------------------------------ | ----------------------------------------------------------- |
| No record or a part of the first one, and nothing else | Begins anew                                                 |
| No record, and only the first four saves of a volume   | Begins anew and tells the page that saved changes were lost |
| No record, and any save after the first four           | Fails with `CORRUPT_DISK`, and changes nothing              |
| A damaged record, and no whole one                     | Fails with `CORRUPT_DISK`, and changes nothing              |
| A record that the device can't read, and no whole one  | Fails with `EIO`, and changes nothing                       |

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

If startup fails with `CORRUPT_DISK`, you can erase the volume and start again.
Ask for confirmation first. This permanently deletes the workspace.

```ts
import { workspaces } from "@waffle-os/runtime/workspaces"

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

Await `runtime.dispose()` even if a command failed. It stops the programs, runs cleanup
functions, saves the volume and releases the page. Repeated calls return the same promise.
If one step fails, the rest still run. Several failures give an `AggregateError`.

If the runtime cannot confirm the final save, disposal rejects with an error whose `code` is
`OWNER_LOST`, except after a broken kernel table. If another step failed too, that error is one
of the `errors` of the `AggregateError`, which has no `code` itself. Look in both places:

```ts
const failure = await runtime.dispose().then(
  () => undefined,
  (error) => error,
)
const errors = failure instanceof AggregateError ? failure.errors : [failure]
if (errors.some((error) => error?.code === "OWNER_LOST"))
  console.error("Changes since the last save may be lost.")
```

After a [broken kernel table](troubleshooting.md#broken-kernel-table) `dispose()` rejects with
that error alone. Changes since the last confirmed save may be lost then, but one that was already
on its way to the disk can still arrive. Open the workspace again and look at the files before you
repeat a change. The error has no `code`: only its message, which begins with `Broken kernel table`,
tells it apart. So an error without `OWNER_LOST` does not prove that everything was saved.

The message of an `OWNER_LOST` error names the workspace and says where shutdown stopped. A write can reach the disk
even if the page never gets the confirmation. After the workspace is already lost,
disposal resolves, because `onOwnershipLost` has reported that loss.
To find out while you can still retry, call `await runtime.filesystem.sync()`
before closing. See [When storage is full](#when-storage-is-full).

A Worker can stop in the middle of a change to the shared files, for example when a program
that computes without end is stopped at the wrong moment. `dispose()` gives such a Worker about
three seconds. Then it ends all Workers and waits until the browser confirms that this one is
gone, which can take Chromium two seconds. After that the page undoes the unfinished change and
saves. This wait ends after about five seconds, or sooner if `filesystem.shutdownTimeoutMs` is
shorter than four. Without the browser's word nothing is saved. Changes since the last completed
save are lost then, and the page has to be reloaded before it opens the workspace again.
After such a stop `dispose()` rejects even if everything was saved, because it could not end the
programs in the usual way. So a rejection alone does not mean that changes are lost.

A Worker that stops while it writes to a file that it has mapped holds up only the bytes of that
file. The programs end in the usual way, and the last save waits for those bytes until the browser
confirms that this Worker is gone. If that happens in the time that `filesystem.shutdownTimeoutMs`
gives the save, `dispose()` resolves and everything is saved. If it doesn't, those bytes are lost
and `dispose()` rejects with `OWNER_LOST`.

### Start another runtime on the same page

Only one runtime can own a page. `runtimeAvailability()` from `@waffle-os/runtime`
returns a snapshot. While its state is `RuntimeAvailabilityState.Held`, wait for
`snapshot.released(signal)`. Aborting the wait leaves disposal running.
Read the state again after the wait. Another caller may have taken the page.
Only `createRuntime()` claims a free page.

### Cleanup functions

An app can add its own cleanup with `runtime.onDispose(cleanup)`, and a package in `runtime.programs` can have a `dispose`
hook. For a [separate installation](guides/install-program-packages.md#uninstall), call `installation.dispose()` first. They run after all programs have ended: the packages' hooks first, side by side, then the
`onDispose` functions one after the other, the last registered first. They may use files, and what
they write is saved.

`dispose()` waits for each of them, however long it takes. `shutdownTimeoutMs` doesn't end that wait.
Until the last one has ended, the storage and the page stay taken: no other tab can open the
workspace, and the page can't create another runtime. So a cleanup that waits for something outside,
such as a server, needs a time limit of its own:

```ts
runtime.onDispose(async () => {
  await fetch("/session/end", { method: "POST", signal: AbortSignal.timeout(5000) })
})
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
- Unsaved changes keep their [file and name rows](vfs.md#mounts) in memory. If changes fill the tables,
  looking up a saved file that needs a free row can fail with the same cause, even to delete it. A successful
  save lets the disk Worker make room again.
- A [mapped file](guides/shared-memory-files.md) can be changed without any call, so programs don't hear
  that it has no room. Its changes are saved only as far as there are free blocks, and the rest stays in memory.
  A `sync()` or `fsync` fails with `ENOSPC` until all of it is saved. Other changes and deletions are saved all the same.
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
that loses its workspace during that save leaves its note too, unless its app has heard of that loss already.
What was only in `/tmp` is no loss, because every start empties that. The next page usually looks for
notes about a second after its start, so that nothing else waits for `localStorage`. It looks earlier when it gives
its storage up, is left or ends before that.

For ordinary writes the next page compares the time in the note with what was on the disk when it opened the
workspace. So a save that ended after the old page is no loss. For the bytes of a
[mapped file](guides/shared-memory-files.md) no time on the disk says whether they were saved, so there the note alone
decides. If their save ends only after the old page has looked for the last time, the next page can warn although
nothing is missing.

If a page closes during `dispose()`, the browser can end it before the app hears that the disk failed.
The note stays in that case. If the app does receive the error from `dispose()`, the next page may report
the same loss again.

In one rare case the error names ordinary writes that are there after all. A page is left while the browser is still opening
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

## When a page freezes in WebKit

A known WebKit fault can freeze a tab while the browser closes or extends a saved
volume. The page stops responding and cannot recover on its own. Close the frozen
tab and reopen the site. This fault has been reproduced in WebKit tests on Linux.
How often it happens in Safari is unknown.

An app can reduce the risk of losing work by calling `await runtime.filesystem.sync()`
after important changes. A completed sync covers those changes. A sync still waiting
when the page freezes never answers. Later edits can be lost.

The frozen tab keeps the workspace lock. Another tab waits or reports
`WORKSPACE_BUSY`, depending on `onBusy`. If presence reports
`wait: "suspended-leader"`, suggest closing the unresponsive tab. The waiting tab
can then start. A runtime with only in-memory storage has no volume file to close or extend.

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

### Reserving space in a file

The Rust kernel counts missing pages before `posix_fallocate` reserves space, including holes
inside the current file. If the range cannot fit, the call returns `ENOSPC` without taking any
pages. A failed call never increases the file size or overwrites existing data.

If a truncate or another allocation's rollback removes pages during the call, Waffle counts
the whole range again. A successful call can therefore grow the file after a truncate. Repeated
truncates can keep the call from finishing. Ordinary writes let it continue.

Near capacity, `posix_fallocate` can return `ENOSPC` even when the range fits. This can happen
if another writer fills holes while the disk Worker saves changes, both during the first count
and during a recount. Waffle recounts only once so ordinary writes cannot keep it counting
forever. The refusal leaves the file's size and data as other writers left them. Retrying after
the writes and saves finish can succeed.

Unlike Linux tmpfs, Waffle can keep some pages charged after a failed call. If another file takes
the remaining space between batches, Waffle returns the pages it can still identify as untouched
additions from the last batch. Earlier batches can stay charged. A write to the same file or a
stopped caller can also leave pages charged. Truncating the file releases pages beyond the new
end. Removing the file releases the rest once the last reference closes.

## Park a hidden page

Mobile browsers freeze or discard hidden pages, and a frozen page cannot close its OPFS handles. So
that another tab can open the workspace meanwhile, a hidden page can park its storage while its
processes stay in memory. `workspaceOwnership.park` picks when:

| `park`             | On `hidden`                                                         |
| ------------------ | ------------------------------------------------------------------- |
| `"auto"` (default) | Parks on engines that freeze hidden pages (iOS, touch-only Android) |
| `"hidden"`         | Parks on every hidden page                                          |
| `"never"`          | Keeps the lock without requesting a sync                                       |

Every policy tries to park when the page enters the back/forward cache.
The disk Worker tries to save the volume, closes its file and releases the
workspace lock. The runtime keeps its processes in memory. Calls that need
the disk wait. While parked, `runtime.filesystem.state.parked` is `true`
and the status stays `"ready"`.

What a program changes during the park's last save goes into a second one, if the first succeeded and
took less than 125 ms. That time only decides whether the second save starts. The second has no limit of
its own, and another owner waits until it is done. There is never a third. A `sync` that a program asks
for during the first save is answered when the second one succeeds, but does not start one by itself.
Without a second save it waits until the page has its storage back.

The first save also takes up to 1 MiB of changes in [mapped files](guides/shared-memory-files.md), if the
volume has that much written space to spare. If the device refuses them, the other changes are saved
alone. What is left of the mapped files goes into the second save.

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

On return, the page has one second to regain the workspace lock. Even a
reader can keep it locked that long. If the page regains the lock, it
reopens the volume and checks the mark in its root record. A writer
changes that mark before its first change. A reader that released the
lock in time leaves the mark alone.

If the volume is unchanged, waiting calls resume. If the lock stays busy
or the volume changed, the runtime loses ownership. Pending and later
filesystem calls reject with `OWNER_LOST`, the status becomes `"failed"`
and `filesystem.onOwnershipLost` receives an `OwnerLoss`.

| `reason`         | Meaning                                                                                                                   |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `"superseded"`   | Another owner holds the lock, removed the workspace, or wrote it while this page was parked.                              |
| `"storage-lost"` | The volume's storage is gone or was replaced, such as after the site's data was cleared.                                  |
| `"fault"`        | The disk Worker failed after startup or could not release the volume cleanly. |

Programs go on. They can read what is still in memory, and whatever needs the storage fails with `EIO`.
Name lookups with `runtime.network()` go on too.

Storage lost while the runtime is still starting is reported the same way: `ownershipLost` is `true`
and `onOwnershipLost` has run with `"storage-lost"` before `ready()` rejects with the same error. A
damaged volume, a busy workspace, a storage handoff that times out or
a disk Worker that fails during startup rejects `ready()`. Set `onOwnershipLost` right after `createRuntime()`: it runs once, and a listener set
after the loss is not called.

After `"superseded"` or `"fault"`, dispose the runtime and create a new one to boot from what is
stored. After `"storage-lost"`, reload the page first: once the site's data was cleared, Chromium
gives new Workers other Web Locks than the page has, so a runtime created in the same page can fail
to start.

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
import { shareTerminal } from "@waffle-os/runtime/workspaces"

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

Each workspace occupies one file in the site's Origin Private File System.
Waffle escapes the name with `encodeURIComponent`, escapes dots as `%2E` too,
then appends a dot and a random identifier. The escaped name must have 1 to 200
characters. Keep using the original name in `filesystem.name`.

## Storage cleared under a live runtime

Clearing site data can delete a volume while a tab still has it open.
Waffle checks for changes to the site's storage and reports a loss through
`filesystem.onOwnershipLost` with reason `"storage-lost"`.
Pending and later filesystem calls can fail with `OWNER_LOST`.
Changes that have only reached memory can be lost.

Waffle recognizes a clear by a small IndexedDB database named `waffle-site-sign`.
Keep it if your app deletes databases of its own. A storage restart that leaves the
database intact doesn't count as a clear. Without `indexedDB`, an idle page notices
the clear at its next save or when its window gets the focus.

When the page detects a clear, it ends the disk Worker and `dispose()` rejects with
`OWNER_LOST`. If the page misses the clear and the Worker stops responding,
`shutdownTimeoutMs` limits the wait. `OWNER_LOST` then means the page could not
confirm the last save. `eraseCorrupt` rejects with `OWNER_LOST` after a clear too.
If its Worker stops reporting progress, it fails with `EIO` and doesn't repeat the deletion.

Reload all old tabs before starting again. In Chromium an old page and a new
Worker can see different Web Locks after a clear. Creating another runtime
in the old page may fail. Never clear site data automatically on a retry.
Another tab may already have saved new files.

Chromium 161 also has a fault when the site is cleared while a file is open. The call that closes the file may never
return, and its Worker can keep its Web Locks even after its page was closed or reloaded. The next page takes the
workspace's lock from it after about two seconds, once the site has no file of that workspace, the old page is gone and
the Worker's own file is gone too.

### Several files with one name

In Chromium 161 a page that started before a clear can still make a file beside the
one of a new tab. A start opens the file that isn't empty. If more than one has data,
the start and `eraseCorrupt` fail with `EIO`, name the files and change none of them.
Close the site's tabs, back up the named files outside the site, then move the
unwanted ones out of the OPFS root before you reopen the workspace.
