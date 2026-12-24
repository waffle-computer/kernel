---
"@waffle-os/runtime": patch
---

A fork that fails halfway ends only the program that asked for it. When a program had broken the memory where a fork saves its stack, or the browser had no room for the module that forked processes go on in, other programs in the same Worker could stop for ever. A program that still can go on now hears `ENOMEM` or `EAGAIN` from `fork`.
