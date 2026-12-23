# 011. Store persistent workspaces in OPFS

## Status

Accepted. Supersedes [ADR 003](003-select-filesystem-guarantees-not-backends.md).

## Context

An application reopening a named disk needs to know where its files went.
Automatic backend selection could send the same request to a different
store when browser capabilities changed. Each open disk also competes for
the origin's synchronous file handles.

## Decision

Use `memory` for temporary roots and the origin private file system (OPFS)
for persistent ones. The only persistent disk format is `waffle-diskfs-v1`.
If OPFS or Web Locks are unavailable, a persistent open fails.

The filesystem kernel owns the mount table. Each workspace writer takes
an [exclusive Web Lock](../../packages/waffle/vfs/diskfs/workspace-lock.ts)
before opening the disk. A competing open fails by default or waits with
`onBusy: "wait"`. The page owns the [elastic OPFS I/O pool](../../packages/waffle/vfs/diskfs/opfs-io-host.ts).
It starts I/O Workers, budgets synchronous access handles across volumes
and trims allocations to make room for other volumes and catalog writes.

Keep the [workspace catalog](../../packages/waffle/vfs/diskfs/workspace-catalog.ts)
in two OPFS slots. A writer updates and flushes the inactive slot under a
catalog lock. Readers take no lock. They check the checksums and select the
newest valid sequence. A writer can make healthy slots look damaged to a reader
it overlaps, so a reader that finds damage reads again under the lock before it
reports it. WebKit can take the lock back from a suspended page. Once that
page knows that it lost the lock, it stops before its next write, but one it had
already sent still lands. It replaces a whole slot, so it can overlap that second
read, or undo a change that another page made meanwhile and was told is saved.
After a clear of the site's data in Chromium, a page from before it has other Web
Locks than new pages, so the write of a new page can overlap its second read too.
A valid newer format stops an older reader from overwriting it. Imports stay in
draft until the new volume has synced.

### Storage root

The volumes and the catalog live in two sibling directories, `waffle-disks-<suffix>` and
`waffle-workspace-catalog-<suffix>`, that share one random suffix. The
[storage root](../../packages/waffle/vfs/diskfs/opfs-layout.ts) is the only code that turns the suffix
into a path.

The suffix exists because of a clear. Chromium can keep the lock of a sync access handle that was
open while the site's data was cleared, on the file's path, until the browser restarts. No page or
Worker holds the lock and nothing can ask for its release. With fixed names, every later page waited
for `meta` and failed with `STORAGE_HANDOFF_TIMEOUT`. A longer wait cannot help, and a fallback name
after a failed open would have to guess whether the holder is a live page. With a random name there
is nothing to wait for: a clear deletes the directories, so the next page finds none and makes new
ones. One suffix covers both directories, so pages agree on one thing only.

Storage from before the suffix has the plain names. It counts as a root with an empty suffix, so
those workspaces open where they are. A root with a suffix always wins over it. Both exist only when
a page that still runs an earlier version makes the plain one after the election. What that page
saves there is hidden once the site runs a version with suffixes again. Letting the plain root win
instead would hide the work saved under the suffix, so one of the two has to lose.

Two pages can need a root at the same moment, and after a clear of every storage type Chromium gives
old and new pages separate Web Locks, so no lock can decide. Listing again and taking the first name
does not decide either: a page that lists before the second directory exists has already started
writing to its own. Instead each page creates a candidate, removes every other candidate, and then
marks its own with a file in it. The browser decides between the last two steps: it refuses to
remove a directory that holds a file, and to create a file in a directory that is gone. Of two
candidates, the page that made the later one sees the earlier one when it lists, so it can mark its
own only once the earlier one is gone unmarked. Two candidates are therefore never both marked. The
mark is a file because WebKit creates missing parents along with a directory, which would bring a
removed candidate back. Pages that get in each other's way try again after a random delay of at most
20 ms. A candidate whose page closed before marking it holds nothing, and the next election removes
it.

An election also gives way to an earlier version. If the plain directories appear by the time a page
lists the other candidates, it drops its own and uses them. A page of this version that settles on
the plain directories first removes every candidate. One it lists can then no longer be marked, and
the page of one made later lists the plain directories and drops it. So from the first page of this
version that uses the plain directories on, no election can hide them.

One case is left. A page lists, finds no plain directories and stops before its mark. A page of an
earlier version then makes them, and no page of this version opens storage before the mark lands.
What that earlier page saves is hidden, not deleted. The electing page could list once more after
its mark, but by then another page may have saved work under the suffix, so it cannot take the mark
back.

In Chromium 159 a create, open or removal through a handle from before a clear of all storage types
can leave the site's OPFS unusable. A page therefore creates its candidate through a fresh OPFS
root. No check is atomic with the next call. Even a lookup or listing can do harm if a clear
overtakes it. In a persistent profile, listing an old root after a new page saved files deleted
those files, including the election mark. The directories remained, and another election chose
a different suffix. A successful directory create cannot tell us the files survived.

The initial root listing can fail with `InvalidStateError` both when the site is broken and when
only that handle is stale. Chromium distinguishes the two buckets in `isSameEntry`, even though
both roots have the same path. Waffle compares the failed root with a newly obtained root without
reading its contents. Only a match yields `STORAGE_RESTART_REQUIRED`. A mismatch, an inconclusive
comparison or a later `InvalidStateError` ends the open with an I/O error. Waffle never lists the
root again to diagnose the failure or retries a lookup on a captured child handle. A new open
starts with a new root.

Another tab can repair storage after the comparison, so the error cannot establish that a clear
would be safe. Waffle cannot prevent Chromium from deleting files when a clear overtakes the
original operation or when an old page closes a sync handle.

Opening a root never creates a directory that existed when the page found the root. If a clear
removed it meanwhile, the open fails. Creating it again would save files where no later page looks,
or, without a suffix, use the paths that may be locked. Only the half of the pair that was missing
is created, and it is removed again if the other half has gone by then and it is itself still there.
In WebKit, creating a volume's directory also creates a missing parent, so a volume open that a
clear overtakes could still bring the parent back without its mark. Only the page that opened it
would then use it. This did not happen in 250 rounds of clearing WebKit and Firefox during an open.
In WebKit 27.2 a create through an old handle brought the parent back after `removeEntry`, but after a
`Clear-Site-Data` response it failed with `UnknownError` and left nothing. Waffle never removes a
marked root with `removeEntry`, so no way to get here is known. Safari's own dialog for clearing data
was not tested, so pages still allow for such a directory.

An election removes only empty directories. One that holds something but no mark lost its mark to a
clear, and a page from before the clear wrote there since. Nothing is saved in a root before its
mark is made, and a root is marked once, so this directory can never be marked again. A page
therefore leaves it alone, also while a file in it is open, and elects or uses another root. It
stays until the next clear.

The files of a workspace can stay the same way. If the site's data is cleared after `create` or
`import` wrote its draft row and before it made the volume's directory, it fails with `ENOENT` and
leaves that directory without a row. No list shows it and no sweep removes it. The page that made it
cannot safely remove it either: a clear also splits the Web Locks, so a page from after the clear may
have opened the directory as a named root and saved work there. It costs some disk space until the
next clear.

## Consequences

There is no automatic IndexedDB migration. Open old data in the original
build and [export it before upgrading](../reference/compatibility.md#move-an-existing-workspace).
Use [workspace sessions](../storage.md) to release leases on shutdown and
`WAFDA001` archives to move compatible disks between installations.
