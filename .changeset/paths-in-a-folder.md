---
"@waffle-os/runtime": patch
---

With the kernel's core in Rust, programs reach a folder of the computer without the core in TypeScript. The core follows a path up to the folder, the host makes the call there, and a path that leaves the folder again goes on in the core. A file opened there has its place in the kernel before the computer makes or empties anything.

With either core, a file of the folder that has two descriptors is closed whole also when the runtime ends a thread that waits for the computer to close the first one.

A program that closes a file of the folder now hears it from `close` when the computer has lost something that was written before, as on Linux: `EIO`, `ENOSPC` or `EDQUOT`. The file is closed all the same. Until now such an error ended the program's call with an exception. Bun never reports such errors, so there `close` still succeeds.
