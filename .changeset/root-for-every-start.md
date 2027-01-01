---
"@waffle-os/runtime": patch
---

A program built with the WASI SDK, Rust's `wasm32-wasip1` or Go finds its files however it was started. Before, a parent that closed all descriptors for the child, or passed a file as descriptor 3, as Python's `subprocess` does with `pass_fds=(3,)`, left such a program without the root directory, and it could open nothing.
