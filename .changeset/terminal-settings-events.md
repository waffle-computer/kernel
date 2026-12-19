---
"@waffle-os/runtime": patch
---

After `tcsetattr`, an `EPOLLET` watch on a terminal slave now reports readable input and writable output again, even when the settings stay the same. As on Linux, `TCSAFLUSH` drops pending input, so an input-only watch stays quiet.
