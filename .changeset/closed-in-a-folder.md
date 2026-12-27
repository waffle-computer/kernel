---
"@waffle-os/runtime": patch
---

In Node and Bun, the kernel's core in Rust locks files in a folder of the computer itself, and says when no program has one of them open any more, so that it is closed on the computer too. With either core, a directory of the folder that a program goes to is closed also when its thread is ended in the middle of that.
