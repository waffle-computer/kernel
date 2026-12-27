---
"@waffle-os/runtime": patch
---

With the kernel's core in Rust, a long read from a pipe or a stream socket takes fewer steps. Its bytes go straight from the pipe into the program, and no longer 8 KiB at a time over a place in between. That is only so for a program with one thread that shares its memory with nobody, because the pipe's room can go to another process in the middle of the copy, and nobody may see the bytes of that one. All others read as before. Pages still run the core in TypeScript, which copies in one step already.
