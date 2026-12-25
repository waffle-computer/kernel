---
"@waffle-os/runtime": patch
---

Two programs that have waited equally long for a Worker start in their order. The second one sometimes came first. With the core in Rust, a call that waits for the disk stays in the directory where it began, also when the thread that has left that directory ends meanwhile.
