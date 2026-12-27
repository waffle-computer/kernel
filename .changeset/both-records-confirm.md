---
"@waffle-os/runtime": patch
---

After a save that failed, the next start can find a block of that save that the device doesn't give any more. It goes on with the rest, and an `fsync` then says that this is saved. When the device didn't give the newest root record either at the start after that, a file that was whole on the disk was gone. Now both root records say that this save counts before the `fsync` answers. And a start that can't read the newest root record goes on with the older one when only contents of the last save are wrong. Before, it failed with `EIO` each time.
