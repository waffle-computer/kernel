---
"@waffle-os/runtime": patch
---

A program that waits with `poll` or another epoll for an epoll is always woken. Until now it could sleep on when the epoll had news before that were gone.
