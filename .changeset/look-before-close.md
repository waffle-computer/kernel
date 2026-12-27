---
"@waffle-os/runtime": patch
---

`eraseCorrupt()` no longer hangs when the site's data is cleared while it reads the damaged volume. In Chromium (159 and 161 at least), the call that closes a file from before a clear may never return. `eraseCorrupt()` now looks whether the site was cleared before it closes the file, and fails with `OWNER_LOST`.

It also looks right before it removes the file. In Chromium 159 a removal after a clear can delete what a new tab has saved since, and in Firefox `eraseCorrupt()` reported success after a clear.

A clear between that look and the next call can still do the same as before.
