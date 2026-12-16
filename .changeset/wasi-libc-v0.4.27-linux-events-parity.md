---
"@waffle-os/runtime": patch
---

Pin `waffle-computer/wasi-libc` `waffle-v0.4.27` (exposing `<sys/epoll.h>`, `<sys/eventfd.h>`, `<sys/timerfd.h>`, `<sys/signalfd.h>`, `POLLRDHUP`, `CLOCK_BOOTTIME`/`_ALARM`, and sealed `memfd` flags), add command-harness stubs for the new `runtime_proc` event and epoll imports, and add Rust `libc` ABI parity and compiled C differential Linux-parity coverage.
