---
"@waffle-os/runtime": patch
---

In the Rust kernel, both ends of an anonymous pipe now share permissions and timestamps, including through links in `/proc/self/fd`. On either end of a pipe or named FIFO, `pread` and `pwrite` now return `ESPIPE`. Programs that run JavaScript alongside WebAssembly now report an out-of-memory error when the browser cannot allocate their startup memory.
