---
"@waffle-os/runtime": patch
---

`joinWorkspace()` works on the new kernel. The first visible tab runs the workspace, and the others follow it. When it closes, crashes or parks, one of them starts from what is saved. The first start of a workspace no longer waits a second, and `PresenceWait.OldPage` is gone. Tabs with an older version of Waffle show `wait: "other-version"`. `shareTerminal()` and `lease.serve()` aren't built yet.
