---
"@waffle-os/runtime": patch
---

End `ppoll` and `epoll_pwait` with a mask when their time is up, also while the program leaves a signal for later. They waited for good.
