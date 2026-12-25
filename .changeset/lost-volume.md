---
"@waffle-os/runtime": patch
---

On the new kernel, a page can see that it has lost its workspace. `filesystem.state.status` becomes `"failed"`, and every pending or later file call rejects with `OWNER_LOST`. Before, the status stayed `"ready"`, reads went on from memory, and writes failed with `EIO`.

`ready()` rejects with a `VfsErrnoError` `EIO` when the disk Worker ends by itself during the start. That error had no code.

When `dispose()` couldn't save all files, its error names the workspace. A watch that is opened while the runtime ends, or later, closes at once. Before, `filesystem.watch()` threw then, and `dispose()` rejected when a hook did that.
