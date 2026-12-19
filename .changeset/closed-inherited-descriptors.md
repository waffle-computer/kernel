---
"@waffle-os/runtime": patch
---

`exec` and `fork` no longer fail with `EBADF` when another thread closes or replaces a descriptor at the same time. The new program gets the files that were open when the kernel copied the table, each with its own close-on-exec flag. They also no longer fail on a pipe whose memory is gone, and a pipe that the kernel cannot map for lack of memory now fails the call instead of going missing.
