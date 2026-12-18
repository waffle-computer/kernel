---
"@waffle-os/runtime": patch
---

A program can send the same pipe end over a Unix socket more than once. After the first message was received, read past or dropped, the next `sendmsg` with that end failed with `EBADF`.
