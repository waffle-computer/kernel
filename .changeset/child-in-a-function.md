---
"@waffle-os/runtime": patch
---

Programs can start a child in a function with the new kernel call `runtime_proc.fork_call`. The child gets a copy of the memory and begins in `wasi_thread_start`, so the program needs no preparation for `fork`. It works beside threads that go on, in programs that Wafflify has never seen, and in a `vfork` child. To prepare a program with this import, use the `wafflify` of this release or a later one.
