---
"@waffle-os/runtime": patch
---

Add unified wait engine and kernel `eventfd`, `timerfd`, and `signalfd` primitives (`runtime_proc.eventfd`, `timerfd_create`, `timerfd_settime`, `timerfd_gettime`, `signalfd`) with bounded event-notify slot signaling, full `dup`/`fork`/`exec`/`SCM_RIGHTS` inheritance, and WASI grant enforcement.
