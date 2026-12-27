---
"@waffle-os/runtime": patch
---

A tab that shares a workspace takes over after the leading tab was left in the middle of a long write. Chromium froze that page with the workspace's lock, and the other tab waited for up to ten minutes. It now asks for the lock again every 3 seconds, and Chromium then ends the frozen page. The tab hears through `onError` when that page had changes that were not saved.
