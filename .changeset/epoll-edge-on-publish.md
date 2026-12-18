---
"@waffle-os/runtime": patch
---

An `EPOLLET` watch of a pipe's read end no longer misses a write that was half done when the watch looked.
