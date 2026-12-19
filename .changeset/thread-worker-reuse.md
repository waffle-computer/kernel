---
"@waffle-os/runtime": patch
---

A process's next thread runs on the Worker its last one left, so it starts without loading a Worker. A process keeps up to one idle Worker per reported CPU, or one on a page with a memory budget, and they stop with the process, after 30 seconds without a new thread, or when another launch needs their place or memory.
