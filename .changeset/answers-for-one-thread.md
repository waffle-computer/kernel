---
"@waffle-os/runtime": patch
---

A new thread no longer gets the disk error that was meant for a thread that ended while it waited. `fsync` and `sync` also wait when the number of saves starts again at 0.
