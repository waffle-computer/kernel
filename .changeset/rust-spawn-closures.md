---
"@waffle-os/runtime": patch
---

Rust programs with threads can spawn a command with a `pre_exec` closure. The closure runs in the child before the other program starts.
