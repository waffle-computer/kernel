---
"@waffle-os/runtime": patch
---

A page that waits for a file which another tab still has open now looks before each new try whether the site's data was cleared. When it finds a clear, its start ends with `OWNER_LOST`. Before, it asked for the file once more, and some versions of Chromium could then refuse the site's files to every tab until the browser was started again. `eraseCorrupt()` looks before each new try too.
