---
"@waffle-os/runtime": patch
---

After a power cut that takes the last writes, a new volume in the browser's storage opens again, and a file can't become unreadable any more because a save that never finished counts. A nearly full disk no longer refuses a write for which it has room a moment later.
