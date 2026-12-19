---
"@waffle-os/runtime": patch
---

`STORAGE_RESTART_REQUIRED` is now reported only when the browser's storage for the site is really broken. A page that was looking for its storage while the site's data was cleared could report it although the site worked, and an app that answered by clearing the data again would have deleted what a new page had saved.
