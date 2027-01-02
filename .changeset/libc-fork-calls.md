---
"@waffle-os/runtime": patch
---

The pinned Waffle libc is 0.4.38. Threaded C programs can now start a child with `__waffle_fork_call` without a continuation transform. Threads sleep when they have to wait for the allocator, and long `poll` and `select` lists use the heap. `iconv` supports Windows CP932 file names and reports `EILSEQ` when the target encoding lacks a character. After `ungetc` at the start of a file, `fflush` discards the pushed byte even though it returns an error.
