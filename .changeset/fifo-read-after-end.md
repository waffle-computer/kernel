---
"@waffle-os/runtime": patch
---

A FIFO reader that reached the end of the file no longer sees the end a second time before the bytes of a writer that opened, wrote and closed since.
