---
"@waffle-os/runtime": patch
---

`joinWorkspace()` starts the runtime at once when no other page runs the workspace. Before, every joining page first waited 250 ms for a leader to answer. A page now asks the browser whether the workspace lock or the leader's lock is held and waits only if one is, or if the browser does not say. Who owns the storage is still decided by the workspace lock.
