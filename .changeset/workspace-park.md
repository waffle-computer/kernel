---
"@waffle-os/runtime": patch
---

A hidden page can park its persistent workspaces so another tab can open them while its processes stay in memory. `workspaceOwnership.park` chooses when: `"auto"` (the default) parks on engines that freeze hidden pages (iOS and touch-only Android), `"hidden"` parks on every hidden page and `"never"` syncs instead; every policy tries to park on entry to the back/forward cache. A park commits, closes the volume's OPFS handles and releases the workspace lock, and `runtime.filesystem.state.parked` is `true` meanwhile. Back on screen, the runtime resumes in place when no other owner wrote the workspace, proven by a 16-byte open-intent token each writer stamps in `meta` before its first change. Otherwise `filesystem.onOwnershipLost` now receives an `OwnerLoss` whose `reason` is `"superseded"`, `"storage-lost"` or `"fault"`.
