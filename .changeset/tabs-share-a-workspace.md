---
"@waffle-os/runtime": patch
---

`joinWorkspace()` works on the new kernel. The first visible tab runs the workspace, and the others follow it. When it closes, crashes or parks, one of them starts from what is saved. The first start of a workspace no longer waits a second, and `PresenceWait.OldPage` is gone. A tab that still has an older version of Waffle open doesn't join the new ones, because the kernel before this one has its own locks and files. `shareTerminal()` and `lease.serve()` aren't built yet.
