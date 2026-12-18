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
catalog lock. Readers check the checksums and select the newest valid
sequence. A valid newer format stops an older reader from overwriting it.
Imports stay in draft until the new volume has synced.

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
those workspaces open where they are. A root with a suffix wins over it, because only a page that
still runs an earlier version can make the plain one beside it.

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

Only an election creates a directory that has a suffix. An open that a clear overtakes finds it gone
and fails. In WebKit a volume open in that moment can bring the directory back without its mark. No
page uses it.

## Consequences

There is no automatic IndexedDB migration. Open old data in the original
build and [export it before upgrading](../reference/compatibility.md#move-an-existing-workspace).
Use [workspace sessions](../storage.md) to release leases on shutdown and
`WAFDA001` archives to move compatible disks between installations.
