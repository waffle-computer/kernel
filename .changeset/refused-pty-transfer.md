---
"@waffle-os/runtime": patch
---

A rejected process launch now releases the terminal references it inherited. Previously, a closed terminal could keep a PTY slot occupied and cause later opens to fail with `ENOSPC`.
