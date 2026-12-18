---
"@waffle-os/runtime": patch
---

Four storage failures are handled as the documentation says. Writes to a volume that was detached while a file on it is still open are saved in the background, and `sync()` covers that volume too. If its last close loses writes, a `sync()` that runs meanwhile fails, or else the next one does. A disk that breaks while a large file is staged takes unsaved writes back at once, instead of showing them until the next mount. In Firefox, creating a workspace on a full site fails with `ENOSPC` instead of `EIO`. A page that becomes visible again while its storage waits to park leaves no timer behind.
