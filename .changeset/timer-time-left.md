---
"@waffle-os/runtime": patch
---

`timerfd_gettime` and `timerfd_settime` no longer say that a periodic timer has no time left when a tick falls exactly into the call.
