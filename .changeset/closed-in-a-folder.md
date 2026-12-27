---
"@waffle-os/runtime": patch
---

In Node and Bun, the kernel's core in Rust locks files in a folder of the computer itself, and says when no program has one of them open any more, so that it is closed on the computer too. With either core, whoever waits for a lock on such a file gets it also when the thread that closes the file is stopped at that moment.
