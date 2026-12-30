---
"@waffle-os/runtime": patch
---

With the Rust kernel, a Worker that compiles a program ahead of time closes the program's file without holding up other work. A start that failed cannot close a file the same Worker has opened since. A program that keeps changing the mode of an installed file no longer holds up its removal.
