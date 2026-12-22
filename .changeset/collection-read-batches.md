---
"@waffle-os/runtime": patch
---

Garbage collection on an OPFS volume reads the previous tree in batches of up to 32 blocks instead of one block per Worker message. After a large write, the first command waits less for the collection, most of all in Safari and Firefox. A collection checks the same blocks as before and holds at most 256 KiB of blocks it has not checked yet.
