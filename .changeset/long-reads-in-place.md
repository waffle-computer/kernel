---
"@waffle-os/runtime": patch
---

In the Rust kernel, the bytes of a long read from a pipe or a stream socket go straight from the pipe into the program, and not 8 KiB at a time over a place in between. That is only so for a program with one thread that shares its memory with nobody, because the pipe's room can go to another process in the middle of the copy, and nobody may see the bytes of that one. All others read over the place in between.
