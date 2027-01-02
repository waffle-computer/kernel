# Persist the filesystem

The default root lives in memory and is gone when the page closes. To keep files across reloads,
choose OPFS and give the workspace a name.

```ts
import { createRuntime } from "@waffle-os/runtime";

const runtime = createRuntime({
  filesystem: { storage: "opfs", name: "notes", onBusy: "wait" },
});

try {
  await runtime.filesystem.ready();
  const existing = await runtime.filesystem.readText("/visits.txt");
  const visits = Number(existing ?? "0") + 1;
  // Writes the file, then syncs the workspace before resolving.
  await runtime.filesystem.writeFileDurable("/visits.txt", String(visits));
} finally {
  await runtime.dispose();
}
```

Use `storage: "opfs"` for the Origin Private File System, or omit `storage` (default `"memory"`) for
an in-memory root. If OPFS or Web Locks are unavailable or denied, startup fails with
`StorageUnavailableError` (`STORAGE_UNAVAILABLE`).

## When writes reach storage

`writeFile` resolves once the kernel has applied the write. Call
`await runtime.filesystem.sync()` to sync everything written so far, or use `writeFileDurable()`
for one file. `sync()` doesn't wait for other calls that are still under way, so await those first.
`writeFileDurable()` throws `DurableWriteError` when the write or the sync fails.

## One owner per workspace

A workspace has one owner at a time. A second tab that opens the same OPFS workspace with
`onBusy: "error"` (the default) fails with `VfsError` code `WORKSPACE_BUSY`. With `onBusy: "wait"`
it waits until the first tab disposes its runtime, closes or parks. Tabs never share a live
workspace.

By default a hidden page parks on iOS and touch-only Android. It tries to save
and releases its lock. Its processes stay in memory. Set `workspaceOwnership.park`
to `"hidden"` to park on every hide. With `"never"`, hiding alone keeps the lock
and requests no sync. On return, the page must regain the lock within one
second and find the volume unchanged. Otherwise `onOwnershipLost` reports
`"superseded"`. See [Park a hidden page](../storage.md#park-a-hidden-page).

To let a second tab follow the first and take over when it closes, join the workspace's presence
with `joinWorkspace` from `@waffle-os/runtime/workspaces` instead of creating the runtime directly.
Presence starts a runtime only in a visible tab with no leader, and restarts it after a
`superseded` loss. See [Workspace presence](../storage.md#workspace-presence).

## Unsupported formats

Workspaces saved by a newer or unsupported format are not read or migrated. Opening one fails with
`VfsError` code `UNSUPPORTED_FORMAT` and leaves its data alone.

[Back up your files](../storage.md#before-you-upgrade) before changing formats.
See [Filesystem storage](../vfs.md) for the disk format and how tabs hand over the workspace.
