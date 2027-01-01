---
"@waffle-os/runtime": patch
---

A FIFO at the path of `readFile` or `writeFile` doesn't stop the file calls of the page. A read is empty, as at a device, and a write fails with `ENOTSUP`, also at a Unix socket.
