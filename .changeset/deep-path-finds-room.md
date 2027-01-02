---
"@waffle-os/runtime": patch
---

On a disk without room, a call with a path of 64 and more directories that weren't in memory failed with `ENOSPC`, although the disk had room again. Each directory counted as a try to find room.
