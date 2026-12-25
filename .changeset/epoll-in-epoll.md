---
"@waffle-os/runtime": patch
---

A program that waits with `poll` or another epoll for an epoll no longer sleeps on when the epoll had news before that are gone.
