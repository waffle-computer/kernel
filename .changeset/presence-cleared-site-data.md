---
"@waffle-os/runtime": patch
---

Clearing the site's data in Chromium while a page leads a workspace no longer leaves two leaders, or a new page that switches between `"joining"` and `"follower"` thousands of times a second. The first start of a workspace in a browser, or after a clear, now listens for 1 second first. A page that hears a page from before the clear waits with `wait: "old-page"` until that page has closed the workspace's files and been silent for 5 seconds, so the browser no longer deletes what the new page writes. Presence ends on every page that was open during the clear with an `OWNER_LOST` error that asks for a reload, instead of joining again after `"storage-lost"`. Hiding a page after such a clear now reports `"storage-lost"` instead of hanging, and a storage check that cannot read the volume's metadata no longer ends an intact runtime. The presence protocol revision is 2.
