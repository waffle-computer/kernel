---
"@waffle-os/runtime": patch
---

After a save that failed, the next start writes that save again. When the device didn't give a part of it at the first look, that part was left out, and `fsync` still said that all was saved. A power cut could lose it then. The start asks for it up to three times now, and when that doesn't help, the page hears that changes may be missing.

When the browser ends the open file in the middle of a save and a part of that save can't be read back, `fsync` now fails with `EIO` until it can.
