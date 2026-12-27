---
"@waffle-os/runtime": patch
---

C programs built with Waffle libc can read the CPU time of their process and thread. The Rust core also reports the CPU time of children they waited for. Programs can call `system`, use `inotify`, and start a child in its own session or process group.
