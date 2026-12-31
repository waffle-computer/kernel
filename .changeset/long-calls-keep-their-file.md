---
"@waffle-os/runtime": patch
---

A long `read` or `write` stays in the file that it began with, also when another thread puts another file at its descriptor meanwhile, for example with `dup2`. A signal handler runs when such a call is over, as on Linux. If the list of buffers of a `write` becomes empty before the first copy, the call fails with `EFAULT`. If it has copied something by then, it returns the number of bytes.

When memory is short, a page that the disk brings stays until the call that waits for it has seen it.
