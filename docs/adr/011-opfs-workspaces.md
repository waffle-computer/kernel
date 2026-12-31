# 011. Store persistent workspaces in OPFS

## Status

Accepted. Supersedes [ADR 003](003-select-filesystem-guarantees-not-backends.md).

## Context

An application reopening a named disk needs to know where its files went.
Automatic backend selection could send the same request to a different
store when browser capabilities changed. Each open disk also competes for
the origin's synchronous file handles.

## History

The original design pooled OPFS Workers and synchronous file handles
across volumes. A catalog mapped names to those volumes. A writer held
a catalog lock while flushing the inactive one of two slots. Readers
selected the newest valid checksum and sequence. That catalog and the
`waffle-diskfs-v1` format have been retired. The [current format](../storage.md#where-the-files-are)
keeps one volume in one file. Applications keep their own list of names.

## Current decision

Use `memory` for temporary roots and the Origin Private File System
(OPFS) for saved ones. One runtime can open one saved volume. A disk
Worker takes an exclusive Web Lock before opening the volume file.
A competing open fails by default or waits with `onBusy: "wait"`.

### Storage root

The volume lives in [one file](../storage.md#where-the-files-are).
A random suffix gives a replacement volume a fresh path after the
browser clears site data. The application remembers the workspace
name. Two root records and a log belong to the [volume format](../vfs.md#formats).

## Consequences

A persistent start fails if OPFS or Web Locks are unavailable.
[Copy files before upgrading](../reference/compatibility.md#move-an-existing-workspace)
from an earlier format. A runtime never migrates a volume automatically.
[Workspace presence](013-workspace-presence-and-parking.md) lets other
tabs follow the page that holds the lock.
