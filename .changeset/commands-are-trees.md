---
"@waffle-os/runtime": patch
---

A command is everything it starts. `kill()`, `deadlineMs` and `onLeaderExit: "stop"` end all of it, also processes in sessions of their own, and `result` waits until the last one has ended. A kill or a deadline is answered at once while the kernel still starts, and a signal sent right after `spawn()` reaches the program. Signals for one command arrive in the order in which they were sent.

When too many commands run at once, each one that finds no room ends as `start-failed` with `EAGAIN`. A command that ends no longer takes a pipe from one that is just starting.
