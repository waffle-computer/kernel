---
"@waffle-os/runtime": patch
---

A page that is loaded again right after the site's data was cleared no longer waits for its workspace for good. Chromium can keep the old page's storage Worker, with its locks, after that page is gone. The new page now takes the workspace over from it after about two seconds. With `onBusy: "error"` it does the same instead of failing with `WORKSPACE_BUSY`.
