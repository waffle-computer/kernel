---
"@waffle-os/runtime": patch
---

The Rust core keeps a relative lock on the same mounted file when another thread replaces the descriptor. A hard link to an occupied name in a mounted folder now reports `EEXIST`.

An unrelated Worker exit no longer repeats a terminal event in edge-triggered `epoll`. CPU times in `/proc` now count every whole tick.
