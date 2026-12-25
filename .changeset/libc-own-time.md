---
"@waffle-os/runtime": patch
---

C programs built with this version's Waffle libc can read the CPU time of their process and thread, and of the children that they waited for. They can also call `system`, use `inotify`, and start a child in its own session or process group.
