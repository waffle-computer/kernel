---
"@waffle-os/runtime": patch
---

A program that waits for a terminal with `EPOLLET` no longer hangs while a blocked write has more for it. When a read made room and the waiting bytes filled it at once, the terminal held as much as before, so the watch got no event. Both sides of a terminal now give an event for every arrival, as on Linux, also for an end of file typed behind an unread line.
