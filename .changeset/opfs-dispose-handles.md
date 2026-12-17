---
"@waffle-os/runtime": patch
---

Disposing a runtime with an OPFS workspace no longer closes each OPFS file handle one at a time. After the final commit, the volume's handles go with its I/O Worker, and the workspace lock is released once the Worker's exit is proven. Firefox can finish freeing those handles a moment later, so the next owner's opens, removals and extent reclaims wait for them within the handoff budget. On a Firefox profile stored on disk, each handle close cost 20 to 90 ms, so a runtime holding a 64 MiB volume took 1.4 to 1.6 s to dispose. It now takes about 150 ms. Chromium and WebKit are unchanged.

If the page cannot prove the I/O Worker stopped, closing the volume now fails with `EIO` instead of waiting forever, and the workspace's lock is never released in that realm again, whichever runtime or `workspaces` call held it. In that realm, later opens, `remove` and `eraseCorrupt` of that workspace fail with `EIO` at once; other realms find it open elsewhere. Removing a workspace waits up to the handoff timeout for handles the browser is still releasing from a stopped Worker, then fails with `STORAGE_HANDOFF_TIMEOUT`. Before, it failed with `NoModificationAllowedError` right away.
