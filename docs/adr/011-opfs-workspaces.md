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

## Consequences

There is no automatic IndexedDB migration. Open old data in the original
build and [export it before upgrading](../reference/compatibility.md#move-an-existing-workspace).
Use [workspace sessions](../storage.md) to release leases on shutdown and
`WAFDA001` archives to move compatible disks between installations.
