---
"@waffle-os/runtime": patch
---

A hidden page no longer stands still for good when the site's data is cleared during its last save. In Chromium (159 and 161 at least), the call that closes a file from before a clear may never return. The page then heard nothing of its loss, and its calls that need the disk got no answer. `eraseCorrupt()` could hang in the same way. Both now look once more whether the site was cleared before they close the file. After a clear the page hears of it through `onOwnershipLost`, and `eraseCorrupt()` fails with `OWNER_LOST`.

`eraseCorrupt()` also looks right before it removes the damaged file, so that it doesn't delete what a new tab has saved since the clear.

A clear between that look and the next call can still do the same as before.
