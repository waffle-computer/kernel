---
"@waffle-os/runtime": patch
---

A command that is stopped with `kill()`, `signal(9)` or `deadlineMs` now always reports `signaled`. When the program waited for a media, audio or graphics session or for its stdin, the stop ended that first, and now and then the program exited by itself before the kill reached it. The result then said `exited`.
