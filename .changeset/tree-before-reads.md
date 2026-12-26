---
"@waffle-os/runtime": patch
---

A program's earlier write to a large file can no longer be lost when the browser ends the volume's file in the middle of a save, as Safari does when its network process restarts. Until the next save had gone through, such a file could show old contents or fail with `EIO`. When a program changed part of a page in that time, the old rest of the page was saved with it, and `fsync` answered that all was well. When a save fails for good because the volume is damaged, a file that it could not write completely now fails with `EIO` instead of showing old contents, and all other files can still be read.
