---
"@waffle-os/runtime": patch
---

`/proc/self/fd/N` leads to the link itself when descriptor `N` was opened on one with `O_PATH | O_NOFOLLOW`. `chmod` of a link in `/proc` fails with `ENOTSUP`, and its owner may set its times. Both were refused with `EPERM` before. All of this is as on Linux.
