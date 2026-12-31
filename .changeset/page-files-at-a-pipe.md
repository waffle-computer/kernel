---
"@waffle-os/runtime": patch
---

A FIFO at the path of `readFile` or `writeFile` no longer stops all file calls of the page. The page waited there for a program to open the other end. A read is now empty, as at a device, and a write fails with `ENOTSUP`, also at a Unix socket.
