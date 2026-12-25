---
"@waffle-os/runtime": patch
---

End `ppoll` and `epoll_pwait` with a mask when their time is up, also while the program leaves a signal for later. They waited for good.

A read or write of no bytes may name any address, as on Linux, and no longer fails with `EFAULT`. When a signal ends a very long sleep, the time that is left is never negative.
