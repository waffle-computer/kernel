# Persist the filesystem

The default root lives in memory and is gone when the page closes. To keep files across reloads,
pick a persistent backend and name the workspace:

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

`writeFile` resolves once the kernel worker has applied the write. Call
`await runtime.filesystem.flush()` to sync everything written so far, or use `writeFileDurable()`
for one file. `writeFileDurable()` throws `DurableWriteError` when the write or the sync fails.

## One owner per workspace

A workspace has one owner at a time. A second tab that opens the same OPFS workspace with
`onBusy: "error"` (the default) fails with `VfsError` code `WORKSPACE_BUSY`. With `onBusy: "wait"`
it waits until the first tab disposes its runtime, closes or parks. Tabs never share a live
workspace.

On iOS and touch-only Android, a hidden page parks: it commits, closes its OPFS files and lets go
of the workspace while its processes stay in memory. `workspaceOwnership.park: "hidden"` parks on
every hidden page and `"never"` keeps the workspace. Back on screen, the page resumes where it was
if no other tab wrote the workspace meanwhile. Otherwise `runtime.filesystem.onOwnershipLost`
reports `superseded` and the app should start a new runtime. See
[Park a hidden page](../storage.md#park-a-hidden-page).

To let a second tab follow the first and take over when it closes, join the workspace's presence
with `joinWorkspace` from `@waffle-os/runtime/workspaces` instead of creating the runtime directly.
Presence starts a runtime only in a visible tab with no leader, and restarts it after a
`superseded` loss. See [Workspace presence](../storage.md#workspace-presence).

## Unsupported formats

Workspaces saved by a newer or unsupported format are not read or migrated. Opening one fails with
`VfsError` code `UNSUPPORTED_FORMAT` and leaves its data alone.

To list, export, import or delete workspaces without starting a runtime, see
[Storage ownership](../storage.md). Format and lease details are in
[Filesystem storage](../vfs.md).

Before changing storage formats, [export your workspace](../storage.md#before-you-upgrade).
