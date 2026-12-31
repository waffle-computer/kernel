---
"@waffle-os/runtime": patch
---

C programs built with Waffle libc can read the CPU time of their process and thread. They also get the CPU time of the children they waited for. Programs can call `system`, use `inotify`, and start a child in its own session or process group. A program that starts others with `vfork`, such as an interactive shell, keeps its own signal actions.
