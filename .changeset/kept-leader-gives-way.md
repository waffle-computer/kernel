---
"@waffle-os/runtime": patch
---

A page takes over a workspace after the page that had it was left in the middle of a long write. Chromium froze that page with the workspace's lock, and whoever waited got nothing for up to ten minutes: a tab that followed the leader, or a runtime with `onBusy: "wait"`. Both now ask for the lock again every 3 seconds, and Chromium then ends the frozen page. The next owner hears through `onError` when that page had changes that were not saved.
