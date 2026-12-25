---
"@waffle-os/runtime": patch
---

In the kernel's core in Rust, a program that waits with `EPOLLET` hears of each signal of a `signalfd` once, of a periodic timer again only after somebody has read it, looked at it or set it, also of a 0 that is written to an `eventfd` that has a count, and once more of the bytes in a pipe when a writer opens it after there was none, as on Linux. A timer counts further than 32 bits, and `timerfd_settime` refuses a wrong flag or time before it looks for the timer. A change that thousands of `IN_ONESHOT` watches hear of no longer stops the kernel, and an `inotify` with thousands of watches closes faster. Pages still run the core in TypeScript, which stays as it was.
