---
"@waffle-os/runtime": patch
---

`fork` now fails with `ENOMEM` when the browser has no WebAssembly memory left for the child. It used to fail with `EAGAIN`, which tells a program to try again, so bash retried for about 15 seconds before it gave up. At the kernel's own limit on programs `fork` still fails with `EAGAIN`.
