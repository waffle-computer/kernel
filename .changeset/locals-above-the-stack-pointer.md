---
"@waffle-os/runtime": patch
---

Programs built with `wasiBuildConfiguration()`, the CMake toolchain or the Rust SDK keep nothing below the stack pointer any more, where a signal handler could write over it. The C library already protects ordinary locals in such places. This also covers `alloca` and arrays of variable length.
