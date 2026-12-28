---
"@waffle-os/runtime": patch
---

A page takes over a workspace after the page that had it was left in the middle of a long write. Chromium froze that page with the workspace's lock, and whoever waited got nothing for up to ten minutes: a tab that followed the leader, or a runtime with `onBusy: "wait"`. The frozen page now says with another lock that it was stopped. Whoever waits asks for that lock every 3 seconds, and Chromium then ends the page. The next owner hears through `onError` when that page had changes that were not saved.
