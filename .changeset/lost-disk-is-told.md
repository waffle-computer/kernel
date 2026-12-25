---
"@waffle-os/runtime": patch
---

A page is told that its stored files were lost also when the browser never frees the lock of the Worker that had them. Chromium before 161 can do that after the site's data was cleared. The page then waited for ever.
