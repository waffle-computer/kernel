---
"@waffle-os/runtime": patch
---

With the kernel's core in Rust, every state that its tables can't have ends the runtime with the name of the table and the row, as `Broken kernel table: file without handle at row 7`. Until now most of them did something else: the call failed with an error such as `EBADF`, was made again for ever, or trapped without saying what was wrong. A program that is ended in the middle of a call leaves no such state, so it never ends the runtime. Pages still run the core in TypeScript, which doesn't look for this.
