---
"@waffle-os/runtime": patch
---

`poll` on a FIFO's read end no longer reports `POLLHUP` while a writer that opened it after an earlier end of file is still open.
