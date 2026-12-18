---
"@waffle-os/runtime": patch
---

A nonblocking read of a pipe no longer returns `EAGAIN` while bytes are left, when another thread reads the same end. An `EPOLLET` watch reported those bytes only once, so a program that waited for the next event never read them.
