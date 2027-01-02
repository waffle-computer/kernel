---
"@waffle-os/runtime": patch
---

A program that is built for `wasm32-wasip1-threads` and starts no thread runs. Linkers leave `wasi_thread_start` in it and drop the import `wasi.thread-spawn`, and the kernel refused that with `ENOEXEC`. Every such program from Rust's ordinary target was refused, the first hello world too.
