---
"@waffle-os/runtime": patch
---

A process that starts another program while its first thread waits for a record lock (`F_SETLKW`) no longer counts as one that waits. Until now another process that waited for its locks could get `EDEADLK`, although nobody waited in a circle.
