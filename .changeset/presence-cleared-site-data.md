---
"@waffle-os/runtime": patch
---

Clearing the site's data in Chromium while a page leads a workspace no longer leaves two leaders, or a new page that switches between `"joining"` and `"follower"` thousands of times a second. The old leader now checks its storage when a new page cannot see its lock, stops, and only then does the new page lead. Presence ends on every page that was open during the clear with an `OWNER_LOST` error that asks for a reload, instead of joining again after `"storage-lost"`. Hiding a page after such a clear now reports `"storage-lost"` instead of hanging. The presence protocol revision is 2.
