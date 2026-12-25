---
"@waffle-os/runtime": patch
---

On the new kernel, a page can see that it has lost its workspace. `filesystem.state.status` becomes `"failed"`, and every pending or later file call rejects with `OWNER_LOST`. Before, the status stayed `"ready"`, reads went on from memory, and writes failed with `EIO`. A wait for a file lock or for a program's download ends with it too. When a start loses its workspace, the status goes from `"opening"` to `"failed"` and is never `"ready"`, and `ready()` says `OWNER_LOST`.

A tab of `joinWorkspace()` whose app ends its runtime because of such a loss joins the tab that has the workspace now, or asks for a reload when the site's data was cleared. Before, it left for good without a reason when the app did that in `onOwnershipLost`.

`ready()` rejects with a `VfsErrnoError` `EIO` when the disk Worker ends by itself before it has opened the workspace. That error had no code.

When `dispose()` couldn't save all files, its error names the workspace. A watch that is opened while the runtime ends, or later, closes at once. Before, `filesystem.watch()` threw then, and `dispose()` rejected when a hook did that.
