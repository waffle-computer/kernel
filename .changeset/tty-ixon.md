---
"@waffle-os/runtime": patch
---

PTYs with software flow control enabled now pause output on Ctrl-S and resume it on Ctrl-Q. Previously readable output stays available, and waiting writers resume when they have room.
