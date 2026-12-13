---
"@waffle-os/runtime": patch
---

Threads now see changes to `O_NONBLOCK` on a shared anonymous pipe end, including changes made through a duplicate. An empty read or full write that would block returns `EAGAIN` until a thread clears the flag.
