---
"@waffle-os/runtime": patch
---

With the kernel's core in Rust, `/proc/self/fd/N` leads to the link itself when descriptor `N` was opened on one with `O_PATH | O_NOFOLLOW`. `open` used to open the pipe behind a link such as `/proc/self/fd/3`, or found nothing. `chmod` of a link in `/proc` fails with `ENOTSUP`, and its owner may set its times. All of this is as on Linux. Pages still run the core in TypeScript, where `open` was right already and the last two are refused with `EPERM`.
