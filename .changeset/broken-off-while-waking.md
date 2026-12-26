---
"@waffle-os/runtime": patch
---

A program that breaks down while it wakes another one, for example because its stack is full, no longer leaves that one waiting for ever. And when it breaks down while it starts another program, that one ends too.
