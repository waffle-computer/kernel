---
"@waffle-os/runtime": patch
---

A saved volume with a damaged block stays writable while the runtime deletes the old files of `/tmp`. Until now such a delete could also read the block before the one it needed, and when that one was the damaged one, the volume took no more changes.
