---
"@waffle-os/runtime": patch
---

When a system call breaks down halfway, for example because the program's stack is full, the program ends, what the call had begun is taken back, and the other programs go on at once. Before, they could wait until the Worker of that program made its next change, and a program that catches every exception could go on with the call half done. A request in JSON to start a program that names no directory now fails with `EINVAL`.
