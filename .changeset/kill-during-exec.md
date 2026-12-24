---
"@waffle-os/runtime": patch
---

A signal that comes while a program with several threads starts another one with `exec` is no longer lost: either a handler of the old program begins, or the next program gets the signal. Until now `kill` answered 0, also for SIGKILL, and the next program could run on. The next program also always begins with the signal mask of the thread that called `exec`, and signals that waited for that thread still wait.
