---
"@waffle-os/runtime": patch
---

In the kernel's core in Rust, a program that waits with `EPOLLET` for an `epoll` hears of each change there, as on Linux. Before, it could sleep on when the inner `epoll` got more news while it still had some. Asking the inner one, or changing one of its watches that has news, no longer counts as a change. Pages still run the core in TypeScript, which stays as it was.
