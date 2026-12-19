---
"@waffle-os/runtime": patch
---

An `EPOLLET` watch on a terminal slave now gets another input event when `tcsetattr` leaves input readable, even if the settings stayed the same. As on Linux, flushing the input with `TCSAFLUSH` leaves the watch quiet.
